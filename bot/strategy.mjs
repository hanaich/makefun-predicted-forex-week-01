// Arunika Forex Desk — pure strategy core for predicted-forex-week-01.
//
// Scoring is annualized MPPM(gamma=10) over five NY forex-day splits:
//   MPPM ~= 260 * (mean daily return - 5 * daily variance)
// so variance is taxed hard, a liquidation scores the -100 floor, and
// steady diversified trend capture beats lottery leverage. FX majors move
// ~0.4-0.6%/day, so this desk runs gross exposure around 1-2x equity
// (margin is only 5-10%, i.e. liquidation is a non-event at this size),
// diversified across six pairs, vol-scaled, with drawdown brakes.
//
// Everything here is pure and deterministic: no I/O, no clocks except the
// explicit `now` arguments, so the unit tests pin the exact behaviour.

export const PAIRS = [
  // symbol, Kraken OHLC pair for prices, per-pair cap (fraction of equity)
  { symbol: 'EUR-USD.KRAKEN', kraken: 'EURUSD', cap: 0.45 },
  { symbol: 'GBP-USD.KRAKEN', kraken: 'GBPUSD', cap: 0.4 },
  { symbol: 'AUD-USD.KRAKEN', kraken: 'AUDUSD', cap: 0.35 },
  { symbol: 'USD-CAD.KRAKEN', kraken: 'USDCAD', cap: 0.35 },
  { symbol: 'USD-CHF.MASSIVE_FX', kraken: 'USDCHF', cap: 0.35 },
  { symbol: 'EUR-GBP.MASSIVE_FX', kraken: 'EURGBP', cap: 0.3 },
];

export const LIMITS = {
  grossCap: 2.0, // sum |weight| ceiling, fraction of equity
  netCap: 1.2, // |sum weight| ceiling (weights are signed USD-notional)
  orderCap: 0.2, // one order opens/adds at most this (rule: 25%)
  deadZone: 0.14, // |signal| below this -> flat
  targetDailyVol: 0.0055, // portfolio daily-vol budget
};

const clamp = (x, lo, hi) => Math.min(hi, Math.max(lo, x));

export function ema(values, period) {
  if (!values.length) return 0;
  const k = 2 / (period + 1);
  let e = values[0];
  for (let i = 1; i < values.length; i++) e = values[i] * k + e * (1 - k);
  return e;
}

export function rsi(closes, period = 14) {
  if (closes.length <= period) return 50;
  let gain = 0;
  let loss = 0;
  for (let i = closes.length - period; i < closes.length; i++) {
    const d = closes[i] - closes[i - 1];
    if (d > 0) gain += d;
    else loss -= d;
  }
  if (loss === 0) return gain === 0 ? 50 : 100;
  return 100 - 100 / (1 + gain / loss);
}

/** Hourly log-return volatility of a close series. */
export function hourlyVol(closes) {
  if (closes.length < 8) return 0.0012;
  const rets = [];
  for (let i = 1; i < closes.length; i++) {
    if (closes[i] > 0 && closes[i - 1] > 0) rets.push(Math.log(closes[i] / closes[i - 1]));
  }
  const tail = rets.slice(-72);
  const mean = tail.reduce((a, b) => a + b, 0) / tail.length;
  const varr = tail.reduce((a, b) => a + (b - mean) ** 2, 0) / Math.max(1, tail.length - 1);
  return clamp(Math.sqrt(varr), 0.0002, 0.01);
}

/**
 * Trend/momentum signal in [-1, 1] from hourly closes.
 * EMA12/48 trend (45%) + 24h momentum (30%) + 72h momentum (25%),
 * each normalised by realised vol so a quiet pair and a wild pair
 * speak at the same volume; RSI stretch damps chasing extremes.
 */
export function signalFor(closes) {
  if (!closes || closes.length < 60) return 0;
  const last = closes[closes.length - 1];
  if (!(last > 0)) return 0;
  const vol = hourlyVol(closes);
  const trend = (ema(closes.slice(-96), 12) - ema(closes.slice(-96), 48)) / last;
  const mom24 = Math.log(last / closes[closes.length - 25]);
  const mom72 = Math.log(last / closes[closes.length - 73]);
  const squash = (x, scale) => Math.tanh(x / scale);
  let s =
    0.45 * squash(trend, 6 * vol) +
    0.3 * squash(mom24, 4.5 * vol) +
    0.25 * squash(mom72, 8 * vol);
  const r = rsi(closes.slice(-48));
  if (s > 0 && r > 72) s *= 1 - (r - 72) / 70; // stretched long: ease off
  if (s < 0 && r < 28) s *= 1 - (28 - r) / 70; // stretched short: ease off
  // Breakout confirmation: a fresh 48h extreme in the signal direction
  // is the holiday-week trend signature; nudge, never dominate.
  const window = closes.slice(-49, -1);
  if (s > 0 && last >= Math.max(...window)) s = clamp(s * 1.15, -1, 1);
  if (s < 0 && last <= Math.min(...window)) s = clamp(s * 1.15, -1, 1);
  return Math.abs(s) < 1e-9 ? 0 : clamp(s, -1, 1);
}

/**
 * Drawdown brake multiplier from peak-to-current and intraday drawdown.
 * MPPM gamma=10 punishes the left tail quadratically; cutting size
 * early is worth more than the upside given up.
 */
export function brakeScale(peakDd, dayDd) {
  let scale = 1;
  if (peakDd <= -0.04) return 0;
  if (peakDd <= -0.025) scale = Math.min(scale, 0.35);
  else if (peakDd <= -0.012) scale = Math.min(scale, 0.65);
  if (dayDd <= -0.012) return 0;
  if (dayDd <= -0.007) scale = Math.min(scale, 0.5);
  return scale;
}

/**
 * Target signed weights (fraction of equity, USD notional) per symbol.
 * inputs: [{symbol, cap, signal, vol}] plus a global scale (brakes/taper).
 * Vol-targets the book: each pair's weight ~ signal / vol, normalised so
 * the (correlation-blind, hence conservative) portfolio daily vol sits
 * near targetDailyVol, then hard caps per pair / gross / net.
 */
export function targetWeights(inputs, scale = 1) {
  const raw = inputs.map(({ symbol, cap, signal, vol }) => {
    const dailyVol = Math.max(vol * Math.sqrt(24), 0.0015);
    const s = Math.abs(signal) < LIMITS.deadZone ? 0 : signal;
    return { symbol, cap, dailyVol, w: (s / dailyVol) * LIMITS.targetDailyVol };
  });
  // raw w already encodes vol targeting if signals were uncorrelated
  // unit bets; shrink by sqrt(active) to allow for USD-factor correlation.
  const active = raw.filter((r) => r.w !== 0).length;
  const corrShrink = active > 1 ? 1 / Math.sqrt(1 + 0.45 * (active - 1)) : 1;
  let weights = raw.map((r) => ({
    symbol: r.symbol,
    w: clamp(r.w * corrShrink * scale, -r.cap, r.cap),
  }));
  const gross = weights.reduce((a, r) => a + Math.abs(r.w), 0);
  if (gross > LIMITS.grossCap) {
    const f = LIMITS.grossCap / gross;
    weights = weights.map((r) => ({ ...r, w: r.w * f }));
  }
  const net = weights.reduce((a, r) => a + r.w, 0);
  if (Math.abs(net) > LIMITS.netCap) {
    // Trim the largest same-sign weights first (keeps diversification).
    let excess = Math.abs(net) - LIMITS.netCap;
    const sign = Math.sign(net);
    weights = [...weights].sort((a, b) => Math.abs(b.w) - Math.abs(a.w));
    for (const r of weights) {
      if (excess <= 0) break;
      if (Math.sign(r.w) !== sign) continue;
      const cut = Math.min(Math.abs(r.w), excess);
      r.w -= sign * cut;
      excess -= cut;
    }
  }
  return new Map(weights.map((r) => [r.symbol, r.w]));
}

/** USD value of one unit of base currency. Crosses need a USD leg price. */
export function unitValueUsd(symbol, price, usdLegPrice) {
  const [base, quote] = symbol.split('.')[0].split('-');
  if (quote === 'USD') return price;
  if (base === 'USD') return 1;
  // e.g. EUR-GBP: one EUR is worth `price` GBP, each GBP is usdLegPrice USD.
  if (usdLegPrice > 0) return price * usdLegPrice;
  throw new Error(`${symbol}: cross needs USD leg price`);
}

// --- Market calendar (America/New_York; EST = UTC-5 all race week) ------
// Trading days end 17:00 NY on Dec 28/29/30/31 + Jan 4. No orders in the
// 16:55-17:15 NY rollover pause, nor Dec 31 17:00 NY -> Jan 3 17:00 NY
// (New Year + weekend). Race deadline Jan 4 17:00 NY = 2027-01-04T22:00Z.
export const RACE_END_MS = Date.parse('2027-01-04T22:00:00Z');
const WEEKEND_CLOSE_MS = Date.parse('2026-12-31T22:00:00Z'); // Dec 31 17:00 EST
const WEEKEND_OPEN_MS = Date.parse('2027-01-03T22:00:00Z'); // Jan 3 17:00 EST

/** NY wall-clock parts for an instant (handles EST/EDT via Intl). */
export function nyParts(nowMs) {
  const fmt = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/New_York',
    year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', hourCycle: 'h23', weekday: 'short',
  });
  const p = Object.fromEntries(fmt.formatToParts(new Date(nowMs)).map((x) => [x.type, x.value]));
  return {
    dateKey: `${p.year}-${p.month}-${p.day}`,
    minutes: Number(p.hour) * 60 + Number(p.minute),
    weekday: p.weekday,
  };
}

/**
 * What the bot may do at `nowMs`:
 *  - 'closed'  market shut / rollover pause: place nothing
 *  - 'flatten' reduce-only window before weekend close and race end
 *  - 'taper'   trade, but scaled down (last hours of the race)
 *  - 'trade'   normal
 * Flattening into the weekend avoids gap + triple-financing variance;
 * flattening into the deadline locks the final split instead of donating
 * spread on a position scored at mark anyway.
 */
export function marketState(nowMs) {
  if (nowMs >= RACE_END_MS) return { mode: 'closed', scale: 0, why: 'race over' };
  if (nowMs >= WEEKEND_CLOSE_MS && nowMs < WEEKEND_OPEN_MS) {
    return { mode: 'closed', scale: 0, why: 'new year / weekend close' };
  }
  const { minutes, weekday } = nyParts(nowMs);
  // Generic FX weekend: shut Fri 17:00 NY -> Sun 17:00 NY.
  if (
    weekday === 'Sat' ||
    (weekday === 'Sun' && minutes < 17 * 60) ||
    (weekday === 'Fri' && minutes >= 17 * 60)
  ) {
    return { mode: 'closed', scale: 0, why: 'weekend close' };
  }
  if (minutes >= 16 * 60 + 50 && minutes < 17 * 60 + 20) {
    return { mode: 'closed', scale: 0, why: 'daily rollover pause' };
  }
  if (nowMs >= RACE_END_MS - 40 * 60_000) {
    return { mode: 'flatten', scale: 0, why: 'flatten before deadline' };
  }
  if (nowMs >= WEEKEND_CLOSE_MS - 35 * 60_000 && nowMs < WEEKEND_CLOSE_MS) {
    return { mode: 'flatten', scale: 0, why: 'flatten before weekend' };
  }
  const hoursLeft = (RACE_END_MS - nowMs) / 3_600_000;
  if (hoursLeft <= 6) return { mode: 'taper', scale: 0.45, why: 'final hours taper' };
  if (hoursLeft <= 24 && nowMs >= WEEKEND_OPEN_MS) {
    return { mode: 'taper', scale: 0.7, why: 'last day taper' };
  }
  return { mode: 'trade', scale: 1, why: 'open' };
}

/** Round a quantity down to the instrument step, as a decimal string. */
export function floorToStep(qty, step) {
  if (!(qty > 0) || !(step > 0)) return '0';
  const units = Math.floor(qty / step + 1e-9);
  const value = units * step;
  const decimals = Math.min(10, Math.max(0, -Math.floor(Math.log10(step))));
  return value.toFixed(decimals);
}
