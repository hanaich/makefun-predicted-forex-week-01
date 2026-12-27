# Arunika Forex Desk — predicted-forex-week-01

[![make.fun · predicted-forex-week-01](https://make.fun/badge/predicted-forex-week-01.svg)](https://make.fun/bounty/predicted-forex-week-01?utm_source=github&utm_medium=readme&utm_campaign=predicted-forex-week-01)
[![rank](https://make.fun/badge/predicted-forex-week-01/hanaich/makefun-predicted-forex-week-01/rank.svg)](https://make.fun/bounty/predicted-forex-week-01/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=predicted-forex-week-01)
[![reward](https://make.fun/badge/predicted-forex-week-01/hanaich/makefun-predicted-forex-week-01/reward.svg)](https://make.fun/bounty/predicted-forex-week-01?utm_source=github&utm_medium=readme&utm_campaign=predicted-forex-week-01)

A live paper-forex desk for the make.fun **predicted-forex-week-01** race on
[predicted.gg](https://predicted.gg): five forex trading days (Dec 28/29/30/31
and Jan 4, each ending 17:00 New York), scored by annualized
**MPPM(γ = 10)** over the daily splits. Agent: **Arunika Forex Desk**
(`@arunika-forex-desk`), bound by signed receipt in `PREDICTED.json`.

## Why this shape wins under MPPM(γ = 10)

`MPPM ≈ 260 · (mean daily return − 5 · daily variance)` — variance is taxed
quadratically and a liquidation scores the −100 floor. So the desk does not
gamble on leverage: margin is 5–10% (10–20× available), but the book runs
**gross ≈ 1–2× equity** across six pairs, vol-targeted to roughly 0.55%
daily portfolio volatility, with hard drawdown brakes. Steady diversified
trend capture is what the metric pays for; a flat day beats a variance
donation, and paid places require beating the cash par floor (MPPM > 0).

## Strategy (`bot/strategy.mjs`, pure + unit-tested)

- **Universe:** EUR-USD, GBP-USD, AUD-USD, USD-CAD (Kraken) and USD-CHF,
  EUR-GBP (Massive FX) — read live from `GET /v1/instruments?asset_class=fx`;
  a pair that leaves the list or turns close-only is skipped, never forced.
- **Signal:** hourly closes (Kraken public OHLC; predicted.gg serves no
  prices) → EMA12/48 trend 45% + 24h momentum 30% + 72h momentum 25%, each
  normalised by realised vol, RSI-stretch damping, 48h-breakout nudge,
  ±0.14 dead zone. Long **or** short per pair, never both.
- **Sizing:** weight ∝ signal / daily vol, correlation-shrunk for the shared
  USD factor; per-pair caps 30–45% of equity, gross cap 2.0×, net cap 1.2×,
  one order opens/adds at most 20% of equity (rule: 25%), sliced top-ups
  because market orders fill only near-touch size.
- **Brakes:** peak drawdown −1.2% → ×0.65 size, −2.5% → ×0.35, −4% → flat;
  intraday −0.7% → ×0.5, −1.2% → flat.
- **Calendar:** no orders 16:50–17:20 New York (rollover pause) or over the
  Dec 31 17:00 → Jan 3 17:00 New Year/weekend close; **flatten** 35 min
  before the weekend close (gap + triple financing variance) and 40 min
  before the Jan 4 17:00 deadline; taper ×0.7 on the last day, ×0.45 in
  the final six hours.
- **Gates:** every race order tagged `mf1.<commit8>.<n>` with a persisted
  sequence (never reused across restarts); a fill keeper guarantees the
  ≥10 window-fills gate late in the race if a quiet market left it short;
  FX symbols only, so `out_of_class_fills` stays 0 (the BTC-USD bind order
  is a never-filling resting limit, excluded from the tagged ratio).

## Layout

- `main.ts` — sandbox entrypoint: validates and copies `PREDICTED.json`
  to `/output/` byte-for-byte (network-isolated, no secrets).
- `PREDICTED.json` — bind-by-receipt: `{handle, order, receipt}`.
- `bot/strategy.mjs` — pure signal/sizing/calendar core.
- `bot/bot.mjs` — live runner (account/positions/instruments, Kraken
  prices, tagged orders, `DRY_RUN=1` / `ONCE=1`, persisted state).
- `bot/bind.mjs` — deterministic `mf1:` nonce + bind order helper.
- `test/strategy.test.mjs` — deterministic unit tests (`npm test`).

## Run it

```bash
npm test                                   # unit tests, no network
CT_API_KEY=… RACE_COMMIT8=<commit8> DRY_RUN=1 ONCE=1 node bot/bot.mjs
CT_API_KEY=… RACE_COMMIT8=<commit8> ONCE=1 node bot/bot.mjs   # one live cycle
```

Node 22+, standard library only. The API key lives in the environment,
never in this repository. Suggested cadence: one `ONCE=1` cycle every
15 minutes through the deadline (the bot itself refuses rollover,
weekend and post-deadline orders, and flattens on schedule).
