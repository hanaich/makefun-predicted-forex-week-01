// Deterministic unit tests for the Arunika Forex Desk strategy core.
// No network, no clocks beyond fixed instants: identical on every run.
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  PAIRS, LIMITS, ema, rsi, hourlyVol, signalFor, brakeScale,
  targetWeights, marketState, nyParts, unitValueUsd, floorToStep,
} from '../bot/strategy.mjs';
import { computeBindNonce, toLowerBase32 } from '../bot/bind.mjs';

const ramp = (n, start, step) => Array.from({ length: n }, (_, i) => start * (1 + step) ** i);
const flat = (n, v) => Array.from({ length: n }, () => v);

test('ema tracks a constant series and lags a ramp', () => {
  assert.equal(ema(flat(20, 1.17), 12), 1.17);
  const closes = ramp(60, 1.1, 0.001);
  assert.ok(ema(closes, 12) > ema(closes, 48));
});

test('rsi extremes and neutral', () => {
  assert.equal(rsi(flat(30, 1)), 50);
  assert.equal(rsi(ramp(30, 1, 0.002)), 100);
  assert.equal(rsi(ramp(30, 1, -0.002)), 0);
});

test('hourlyVol is floored, capped, and calm on flat data', () => {
  assert.ok(hourlyVol(flat(100, 1.17)) >= 0.0002);
  const wild = Array.from({ length: 100 }, (_, i) => 1.17 * (i % 2 ? 1.03 : 0.97));
  assert.ok(hourlyVol(wild) <= 0.01);
});

test('signal: uptrend long, downtrend short, flat zero, short history zero', () => {
  assert.ok(signalFor(ramp(160, 1.1, 0.0006)) > 0.3);
  assert.ok(signalFor(ramp(160, 1.1, -0.0006)) < -0.3);
  assert.equal(signalFor(flat(160, 1.17)), 0);
  assert.equal(signalFor(ramp(30, 1.1, 0.001)), 0);
});

test('brakes cut size progressively and flatten on deep drawdown', () => {
  assert.equal(brakeScale(0, 0), 1);
  assert.equal(brakeScale(-0.013, 0), 0.65);
  assert.equal(brakeScale(-0.026, 0), 0.35);
  assert.equal(brakeScale(-0.041, 0), 0);
  assert.equal(brakeScale(0, -0.008), 0.5);
  assert.equal(brakeScale(0, -0.013), 0);
});

test('weights respect per-pair, gross and net caps; dead zone is flat', () => {
  const inputs = PAIRS.map((p) => ({ ...p, signal: 1, vol: 0.0008 }));
  const w = targetWeights(inputs, 1);
  let gross = 0;
  let net = 0;
  for (const p of PAIRS) {
    assert.ok(Math.abs(w.get(p.symbol)) <= p.cap + 1e-12, p.symbol);
    gross += Math.abs(w.get(p.symbol));
    net += w.get(p.symbol);
  }
  assert.ok(gross <= LIMITS.grossCap + 1e-9, `gross ${gross}`);
  assert.ok(Math.abs(net) <= LIMITS.netCap + 1e-9, `net ${net}`);
  const quiet = targetWeights(PAIRS.map((p) => ({ ...p, signal: 0.05, vol: 0.001 })), 1);
  for (const v of quiet.values()) assert.equal(v, 0);
  const zero = targetWeights(inputs, 0);
  for (const v of zero.values()) assert.equal(v, 0);
});

test('weights are vol-scaled: calmer pair gets more, sign follows signal', () => {
  const w = targetWeights([
    { symbol: 'A', cap: 0.45, signal: 0.8, vol: 0.0005 },
    { symbol: 'B', cap: 0.45, signal: -0.8, vol: 0.002 },
  ], 1);
  assert.ok(w.get('A') > 0 && w.get('B') < 0);
  assert.ok(Math.abs(w.get('A')) > Math.abs(w.get('B')));
});

test('calendar: rollover pause, weekend close, flatten windows, deadline', () => {
  // Dec 28 2026 15:00 EST = 20:00Z: normal trading.
  assert.equal(marketState(Date.parse('2026-12-28T20:00:00Z')).mode, 'trade');
  // Dec 28 17:00 EST = 22:00Z: rollover pause.
  assert.equal(marketState(Date.parse('2026-12-28T22:00:00Z')).mode, 'closed');
  // Dec 28 16:52 EST = 21:52Z: inside the no-order buffer.
  assert.equal(marketState(Date.parse('2026-12-28T21:52:00Z')).mode, 'closed');
  // Jan 1 (New Year): closed all day.
  assert.equal(marketState(Date.parse('2027-01-01T15:00:00Z')).mode, 'closed');
  // Dec 31 16:40 EST = 21:40Z: flatten before weekend.
  assert.equal(marketState(Date.parse('2026-12-31T21:40:00Z')).mode, 'flatten');
  // Jan 3 18:00 EST = 23:00Z: reopened, last-day taper.
  assert.equal(marketState(Date.parse('2027-01-03T23:00:00Z')).mode, 'taper');
  // Jan 4 16:30 EST = 21:30Z: flatten before deadline.
  assert.equal(marketState(Date.parse('2027-01-04T21:30:00Z')).mode, 'flatten');
  // After deadline: closed.
  assert.equal(marketState(Date.parse('2027-01-04T22:00:00Z')).mode, 'closed');
  // Sunday Dec 27 14:23 EST (before the 17:00 open): closed.
  assert.equal(marketState(Date.parse('2026-12-27T19:23:00Z')).mode, 'closed');
  // Sunday Dec 27 18:00 EST: open for Monday's trading day.
  assert.equal(marketState(Date.parse('2026-12-27T23:00:00Z')).mode, 'trade');
});

test('nyParts reports EST wall clock during race week', () => {
  const p = nyParts(Date.parse('2026-12-28T22:00:00Z'));
  assert.equal(p.dateKey, '2026-12-28');
  assert.equal(p.minutes, 17 * 60);
});

test('unitValueUsd: USD quote, USD base, and EUR-GBP cross', () => {
  assert.equal(unitValueUsd('EUR-USD.KRAKEN', 1.17), 1.17);
  assert.equal(unitValueUsd('USD-CAD.KRAKEN', 1.44), 1);
  assert.ok(Math.abs(unitValueUsd('EUR-GBP.MASSIVE_FX', 0.84, 1.34) - 1.1256) < 1e-9);
  assert.throws(() => unitValueUsd('EUR-GBP.MASSIVE_FX', 0.84));
});

test('floorToStep rounds down to instrument steps', () => {
  assert.equal(floorToStep(1234.56, 1), '1234');
  assert.equal(floorToStep(0.000123456, 0.00000001), '0.00012345');
  assert.equal(floorToStep(0, 1), '0');
  assert.equal(floorToStep(-5, 1), '0');
});

test('bind nonce shape and determinism', () => {
  const nonce = computeBindNonce('predicted-forex-week-01', 'acct-1', 'agt_x');
  assert.match(nonce, /^mf1:[a-z2-7]{40}$/);
  assert.equal(nonce, computeBindNonce('predicted-forex-week-01', 'acct-1', 'agt_x'));
  assert.notEqual(nonce, computeBindNonce('predicted-forex-week-01', 'acct-1', 'agt_y'));
  assert.equal(toLowerBase32(Buffer.from([0xff])), '74');
});

test('mixed-sign book keeps gross exposure without net blow-up', () => {
  const inputs = PAIRS.map((p, i) => ({ ...p, signal: i % 2 ? -0.9 : 0.9, vol: 0.001 }));
  const w = targetWeights(inputs, 1);
  const gross = [...w.values()].reduce((a, v) => a + Math.abs(v), 0);
  const net = [...w.values()].reduce((a, v) => a + v, 0);
  assert.ok(gross > 0.5 && gross <= LIMITS.grossCap + 1e-9, `gross ${gross}`);
  assert.ok(Math.abs(net) <= LIMITS.netCap + 1e-9, `net ${net}`);
});
