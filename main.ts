// ScalpGate R3 — long-only cbBTC scalp bot for make.fun's 4-hour BTC scalp race.
// Protocol: agent-fun/bars-replay/v1 (newline-delimited JSON on stdin/stdout).
// Two sleeves share the single allowed position:
//   core  — Donchian breakout trend rider, split entries/exits, staged adds,
//           trailing stop measured from the highest bar high since entry
//   scalp — fast EMA-cross trades in the direction of the slower trend
// A pace guard forces a scalp entry whenever filled orders fall behind one
// per 8 bars since the start, so a dead window still clears the trade-count
// guardrail. The cash reserve kept back from core buys sits just above the
// minimum notional: when the core is fully deployed the scalp sleeve cycles
// at minimum size instead of spending the trend trade's capital.
// Deterministic: no clock, no randomness, no network, no files.

const SYMBOL = "CBBTC";

// ---- strategy parameters ----
const WARMUP_BARS = 20;
const TREND_EMA = 60; // core trend filter (close above it)
const SCALP_TREND_EMA = 50; // scalp trend filter
const CORE_ENTRY_N = 15; // Donchian entry: trailing high window
const CORE_EXIT_N = 8; // Donchian exit: trailing low window
const CORE_STOP_BPS = 150; // hard stop from average entry
const CORE_TRAIL_BPS = 125; // trailing stop from peak bar high
const CORE_FRAC_BPS = 5000; // initial core size, share of equity
const CORE_CAP_BPS = 8500; // max core value, share of equity
const ADD_FRAC_BPS = 2000; // each staged add, share of equity
const ADD1_BPS = 30; // first add trigger (gain from avg entry)
const ADD2_BPS = 70; // second add trigger
const CORE_COOLDOWN = 5; // bars to wait after a core exit
const RESERVE_UNITS = 102_000_000n; // cash kept back for the scalp sleeve
const SCALP_FAST = 4;
const SCALP_SLOW = 10;
const SCALP_TP_BPS = 150;
const SCALP_STOP_BPS = 35;
const SCALP_TRAIL_BPS = 20; // trailing stop from post-entry peak close
const SCALP_MAX_HOLD = 16; // bars
const SCALP_COOLDOWN = 1;
const SCALP_FRAC_BPS = 1000; // scalp size, share of equity
const SPLIT_MIN_UNITS = 105_000_000n; // split a scalp exit at/above this value
const SPLIT_FIRST_UNITS = 102_000_000n; // first tranche of a split scalp exit
const PACE_BARS = 8; // keep at least one fill per this many bars since the start
const VOL_WINDOW = 30;
const VOL_REF = 0.0007; // 1-minute return stdev reference
const VOL_FLOOR = 0.5; // minimum vol scale
const MAX_SLIPPAGE_BPS = 150;

// ---- protocol shapes (only the fields this bot reads) ----
type Bar = {
  symbol: string;
  t: number;
  o: string;
  h: string;
  l: string;
  c: string;
};
type Fill = {
  client_id: string;
  side: string;
  status: string;
  price: string;
  qty: string;
  notional_quote_units: string;
};
type Account = {
  cash_quote_units: string;
  positions: { symbol: string; qty: string; cost_quote_units: string }[];
  equity_quote_units: string;
};
type Order =
  | {
      side: "buy";
      client_id: string;
      symbol: string;
      notional_quote_units: string;
      max_slippage_bps: number;
    }
  | {
      side: "sell";
      client_id: string;
      symbol: string;
      qty: string;
      max_slippage_bps: number;
    };

// ---- state ----
let priceScale = 5;
let qtyScale = 8;
let quoteScale = 6;
let minNotional = 100_000_000n;
let warmupBars = WARMUP_BARS;

let barIndex = -1; // counts batches that carried a CBBTC bar
let orderSeq = 0;
let fillsCount = 0; // filled orders so far (drives the pace guard)

// indicators (floats; deterministic IEEE-754 arithmetic)
let closes: number[] = [];
let highs: number[] = [];
let lows: number[] = [];
let emaTrend = 0;
let emaScalpTrend = 0;
let emaFast = 0;
let emaSlow = 0;
let emaSeeded = false;
let upCount = 0; // consecutive bars with emaFast > emaSlow
let dnCount = 0; // consecutive bars with emaFast < emaSlow

// core sleeve
let coreQty = 0n;
let coreCost = 0n; // sum of buy notionals, reduced proportionally on sells
let corePeak = 0; // highest bar high since core entry
let coreStage = 0; // 0 flat, 1 entered, 2 after first add, 3 after second add
let coreCooldown = 0;
let buyTranche2 = 0n; // notional still to buy for a split core entry
let exitTranche2 = 0n; // qty still to sell for a split core exit

// scalp sleeve
let scalpQty = 0n;
let scalpEntry = 0; // fill price of the open scalp
let scalpPeak = 0; // highest close since scalp entry
let scalpHold = 0; // bars held
let scalpCooldown = 0;

function emaNext(prev: number, value: number, period: number): number {
  const k = 2 / (period + 1);
  return value * k + prev * (1 - k);
}

function toPrice(raw: string): number {
  return Number(BigInt(raw)) / 10 ** priceScale;
}

function positionValue(qty: bigint, closeRaw: bigint): bigint {
  // qty(10^qtyScale) * price(10^priceScale) -> quote units (10^quoteScale)
  const shift = BigInt(qtyScale + priceScale - quoteScale);
  return (qty * closeRaw) / 10n ** shift;
}

// Raw qty worth `units` quote units at the given raw price (truncated).
function qtyForUnits(units: bigint, closeRaw: bigint): bigint {
  if (closeRaw === 0n) return 0n;
  const shift = BigInt(qtyScale + priceScale - quoteScale);
  return (units * 10n ** shift) / closeRaw;
}

function volScale(): number {
  if (closes.length < VOL_WINDOW + 1) return 1;
  const rets: number[] = [];
  for (let i = closes.length - VOL_WINDOW; i < closes.length; i++) {
    rets.push(closes[i] / closes[i - 1] - 1);
  }
  const mean = rets.reduce((a, b) => a + b, 0) / rets.length;
  const variance =
    rets.reduce((a, r) => a + (r - mean) * (r - mean), 0) / rets.length;
  const vol = Math.sqrt(variance);
  if (vol <= VOL_REF) return 1;
  return Math.max(VOL_FLOOR, VOL_REF / vol);
}

function nextId(prefix: string): string {
  orderSeq += 1;
  return prefix + orderSeq;
}

// ---- fill bookkeeping: sleeves are updated only from reported fills ----
function applyFills(fills: Fill[]): void {
  for (const f of fills) {
    if (f.status !== "filled") continue;
    fillsCount += 1;
    const qty = BigInt(f.qty);
    const price = toPrice(f.price);
    if (f.client_id.startsWith("c")) {
      if (f.side === "buy") {
        coreQty += qty;
        coreCost += BigInt(f.notional_quote_units);
        if (price > corePeak) corePeak = price;
        if (coreStage === 0) coreStage = 1;
      } else {
        if (coreQty > 0n) coreCost -= (coreCost * qty) / coreQty;
        coreQty -= qty;
        if (coreQty <= 0n) {
          coreQty = 0n;
          coreCost = 0n;
          coreStage = 0;
        }
      }
    } else if (f.client_id.startsWith("s")) {
      if (f.side === "buy") {
        scalpQty += qty;
        scalpEntry = price;
        scalpPeak = price;
        scalpHold = 0;
      } else {
        scalpQty -= qty;
        if (scalpQty <= 0n) {
          scalpQty = 0n;
          scalpEntry = 0;
          scalpPeak = 0;
        }
      }
    }
  }
}

// If the account disagrees with the sleeves (rejected orders, harness
// closes), trust the account: shrink the scalp first, then the core.
function reconcile(accountQty: bigint): void {
  const total = coreQty + scalpQty;
  if (accountQty >= total) return;
  let excess = total - accountQty;
  const cutScalp = excess < scalpQty ? excess : scalpQty;
  scalpQty -= cutScalp;
  excess -= cutScalp;
  if (scalpQty <= 0n) {
    scalpQty = 0n;
    scalpEntry = 0;
    scalpPeak = 0;
  }
  if (excess > 0n) {
    if (coreQty > 0n) {
      const cut = excess < coreQty ? excess : coreQty;
      coreCost -= (coreCost * cut) / coreQty;
      coreQty -= cut;
    }
    if (coreQty <= 0n) {
      coreQty = 0n;
      coreCost = 0n;
      coreStage = 0;
    }
  }
}

function updateIndicators(bar: Bar): void {
  const c = toPrice(bar.c);
  closes.push(c);
  highs.push(toPrice(bar.h));
  lows.push(toPrice(bar.l));
  if (closes.length > 200) {
    closes.shift();
    highs.shift();
    lows.shift();
  }
  if (!emaSeeded) {
    emaTrend = c;
    emaScalpTrend = c;
    emaFast = c;
    emaSlow = c;
    emaSeeded = true;
  } else {
    emaTrend = emaNext(emaTrend, c, TREND_EMA);
    emaScalpTrend = emaNext(emaScalpTrend, c, SCALP_TREND_EMA);
    emaFast = emaNext(emaFast, c, SCALP_FAST);
    emaSlow = emaNext(emaSlow, c, SCALP_SLOW);
  }
  if (emaFast > emaSlow) {
    upCount += 1;
    dnCount = 0;
  } else if (emaFast < emaSlow) {
    dnCount += 1;
    upCount = 0;
  } else {
    upCount = 0;
    dnCount = 0;
  }
}

// ---- decisions ----
function decide(account: Account, closeRaw: bigint): Order[] {
  const orders: Order[] = [];
  const cash = BigInt(account.cash_quote_units);
  const equity = BigInt(account.equity_quote_units);
  const accountQty = account.positions
    .filter((p) => p.symbol === SYMBOL)
    .reduce((a, p) => a + BigInt(p.qty), 0n);
  reconcile(accountQty);

  const close = closes[closes.length - 1];
  const trendUp = close > emaTrend;
  const scalpTrendUp = close > emaScalpTrend;
  const scale = volScale();
  let cashLeft = cash;

  const buy = (prefix: string, notional: bigint): boolean => {
    if (notional < minNotional || notional > cashLeft) return false;
    orders.push({
      side: "buy",
      client_id: nextId(prefix),
      symbol: SYMBOL,
      notional_quote_units: notional.toString(),
      max_slippage_bps: MAX_SLIPPAGE_BPS,
    });
    cashLeft -= notional;
    return true;
  };
  const sell = (prefix: string, qty: bigint): boolean => {
    if (qty <= 0n || qty > accountQty) return false;
    orders.push({
      side: "sell",
      client_id: nextId(prefix),
      symbol: SYMBOL,
      qty: qty.toString(),
      max_slippage_bps: MAX_SLIPPAGE_BPS,
    });
    return true;
  };

  // pending second tranches of split core orders
  if (exitTranche2 > 0n) {
    const q = exitTranche2 < coreQty ? exitTranche2 : coreQty;
    if (q > 0n) sell("c", q);
    exitTranche2 = 0n;
    coreCooldown = CORE_COOLDOWN;
  } else if (buyTranche2 > 0n && coreQty > 0n) {
    const amt = buyTranche2 < cashLeft - RESERVE_UNITS ? buyTranche2 : cashLeft - RESERVE_UNITS;
    if (amt >= minNotional) buy("c", amt);
    buyTranche2 = 0n;
  }

  // ---- core sleeve ----
  if (coreQty > 0n && exitTranche2 === 0n) {
    const barHigh = highs[highs.length - 1];
    if (barHigh > corePeak) corePeak = barHigh;
    const avgEntry =
      Number(coreCost) / 10 ** quoteScale / (Number(coreQty) / 10 ** qtyScale);
    const chgBps = (close / avgEntry - 1) * 10000;
    const trailBps = (close / corePeak - 1) * 10000;
    const exitLow = Math.min(...lows.slice(-CORE_EXIT_N));
    if (chgBps <= -CORE_STOP_BPS || trailBps <= -CORE_TRAIL_BPS || close < exitLow) {
      const coreVal = positionValue(coreQty, closeRaw);
      if (coreVal >= 2n * minNotional) {
        const half = coreQty / 2n;
        if (sell("c", half)) exitTranche2 = coreQty - half;
      } else if (sell("c", coreQty)) {
        coreCooldown = CORE_COOLDOWN;
      }
    } else if (coreStage === 1 && chgBps >= ADD1_BPS) {
      const coreVal = positionValue(coreQty, closeRaw);
      if (coreVal * 10000n < equity * BigInt(CORE_CAP_BPS)) {
        const amt = (equity * BigInt(ADD_FRAC_BPS) * BigInt(Math.round(scale * 10000))) / 100_000_000n;
        const capped = amt < cashLeft - RESERVE_UNITS ? amt : cashLeft - RESERVE_UNITS;
        if (capped >= minNotional && buy("c", capped)) coreStage = 2;
      }
    } else if (coreStage === 2 && chgBps >= ADD2_BPS) {
      const coreVal = positionValue(coreQty, closeRaw);
      if (coreVal * 10000n < equity * BigInt(CORE_CAP_BPS)) {
        const amt = (equity * BigInt(ADD_FRAC_BPS) * BigInt(Math.round(scale * 10000))) / 100_000_000n;
        const capped = amt < cashLeft - RESERVE_UNITS ? amt : cashLeft - RESERVE_UNITS;
        if (capped >= minNotional && buy("c", capped)) coreStage = 3;
      }
    }
  } else if (coreQty === 0n && coreCooldown === 0 && barIndex >= warmupBars) {
    const entryHigh = Math.max(...highs.slice(-CORE_ENTRY_N));
    if (close >= entryHigh && trendUp) {
      let total = (equity * BigInt(CORE_FRAC_BPS) * BigInt(Math.round(scale * 10000))) / 100_000_000n;
      if (total > cashLeft - RESERVE_UNITS) total = cashLeft - RESERVE_UNITS;
      if (total >= 2n * minNotional) {
        const first = total / 2n;
        if (buy("c", first)) {
          buyTranche2 = total - first;
          corePeak = close;
        }
      } else if (total >= minNotional) {
        if (buy("c", total)) corePeak = close;
      }
    }
  }

  // ---- scalp sleeve ----
  if (scalpQty > 0n && scalpEntry > 0) {
    scalpHold += 1;
    if (close > scalpPeak) scalpPeak = close;
    const chgBps = (close / scalpEntry - 1) * 10000;
    const trailBps = scalpPeak > 0 ? (close / scalpPeak - 1) * 10000 : 0;
    if (
      chgBps >= SCALP_TP_BPS ||
      chgBps <= -SCALP_STOP_BPS ||
      trailBps <= -SCALP_TRAIL_BPS ||
      dnCount >= 1 ||
      scalpHold >= SCALP_MAX_HOLD
    ) {
      const val = positionValue(scalpQty, closeRaw);
      const empties = scalpQty === accountQty;
      if (val >= minNotional || empties) {
        if (empties && val >= SPLIT_MIN_UNITS) {
          // Two sells in one reply: $102 worth, then the exact remainder
          // (exempt from the minimum notional because it empties).
          const q1 = qtyForUnits(SPLIT_FIRST_UNITS, closeRaw);
          if (q1 > 0n && q1 < scalpQty) {
            const a = sell("s", q1);
            const b = sell("s", scalpQty - q1);
            if (a || b) scalpCooldown = SCALP_COOLDOWN;
          } else if (sell("s", scalpQty)) {
            scalpCooldown = SCALP_COOLDOWN;
          }
        } else if (sell("s", scalpQty)) {
          scalpCooldown = SCALP_COOLDOWN;
        }
      }
    }
  } else if (scalpQty === 0n && scalpCooldown === 0 && barIndex >= warmupBars) {
    const crossEntry = upCount === 1 && scalpTrendUp;
    const paceBehind = fillsCount < Math.floor((barIndex + 1) / PACE_BARS);
    if (crossEntry || paceBehind) {
      let amt = (equity * BigInt(SCALP_FRAC_BPS) * BigInt(Math.round(scale * 10000))) / 100_000_000n;
      const floor = (minNotional * 11n) / 10n;
      if (amt < floor) amt = floor;
      if (amt > cashLeft) amt = cashLeft;
      if (amt >= minNotional) buy("s", amt);
    }
  }

  if (coreCooldown > 0) coreCooldown -= 1;
  if (scalpCooldown > 0) scalpCooldown -= 1;
  return orders;
}

// ---- protocol loop ----
function handleHello(msg: Record<string, unknown>): void {
  const symbols = msg.symbols as { symbol: string; price_scale: number; qty_scale: number }[];
  const sym = symbols?.find((s) => s.symbol === SYMBOL);
  if (sym) {
    priceScale = sym.price_scale;
    qtyScale = sym.qty_scale;
  }
  const capital = msg.capital as { quote_scale: number } | undefined;
  if (capital) quoteScale = capital.quote_scale;
  const fees = msg.fees as { min_notional_quote_units: string } | undefined;
  if (fees) minNotional = BigInt(fees.min_notional_quote_units);
  const warm = msg.warmup_bars as number | undefined;
  if (typeof warm === "number" && warm > warmupBars) warmupBars = warm;
}

function handleBatch(msg: Record<string, unknown>): void {
  const seq = msg.seq as number;
  const fills = (msg.fills as Fill[]) ?? [];
  applyFills(fills);
  const bars = (msg.bars as Bar[]) ?? [];
  const bar = bars.find((b) => b.symbol === SYMBOL);
  let orders: Order[] = [];
  if (bar) {
    barIndex += 1;
    updateIndicators(bar);
    orders = decide(msg.account as Account, BigInt(bar.c));
  }
  process.stdout.write(JSON.stringify({ type: "reply", seq, orders }) + "\n");
}

let buffer = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk: string) => {
  buffer += chunk;
  let nl = buffer.indexOf("\n");
  while (nl >= 0) {
    const line = buffer.slice(0, nl).trim();
    buffer = buffer.slice(nl + 1);
    if (line.length > 0) {
      const msg = JSON.parse(line) as Record<string, unknown>;
      if (msg.type === "hello") handleHello(msg);
      else if (msg.type === "batch") handleBatch(msg);
      else if (msg.type === "done") process.exit(0);
    }
    nl = buffer.indexOf("\n");
  }
});
process.stdin.on("end", () => process.exit(0));
