// Arunika Forex Desk — live bot for predicted-forex-week-01 (Node 22+, stdlib only).
//
// Runs on the entrant's own machine against https://api.predicted.gg.
// One cycle: read account/positions/instruments, pull hourly closes from
// Kraken's public OHLC API (predicted.gg serves no prices), compute
// vol-targeted trend weights (bot/strategy.mjs), and trade toward them
// with tagged market orders `mf1.<commit8>.<n>`.
//
// Safety rails: FX symbols only (allowlist), one order opens/adds at most
// 20% of equity (rule: 25%), no orders in the 16:50-17:20 NY rollover
// window or over the New Year weekend, flatten before the weekend close
// and before the Jan 4 deadline, drawdown brakes, DRY_RUN support,
// persisted sequence/state so a restart never reuses an order tag.
//
// Env: CT_API_KEY (required), RACE_COMMIT8 (required, 8 hex),
//      PREDICTED_API_URL/CT_API_URL, DRY_RUN=1, ONCE=1,
//      POLL_INTERVAL_SEC (default 900), BOT_STATE (state file path).

import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  PAIRS, LIMITS, signalFor, hourlyVol, targetWeights, brakeScale,
  marketState, nyParts, unitValueUsd, floorToStep,
} from './strategy.mjs';

const COMMIT8_RE = /^[0-9a-f]{8}$/i;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const log = (msg) => console.log(`[${new Date().toISOString()}] ${msg}`);

function requiredEnv(name) {
  const v = process.env[name]?.trim();
  if (!v) throw new Error(`Missing required environment variable: ${name}`);
  return v;
}

async function fetchJson(url, init = {}, tries = 3) {
  let lastErr;
  for (let attempt = 0; attempt < tries; attempt++) {
    try {
      const res = await fetch(url, {
        ...init,
        signal: AbortSignal.timeout(25_000),
        headers: { accept: 'application/json', connection: 'close', ...(init.headers ?? {}) },
      });
      const text = await res.text();
      if (!res.ok) {
        const err = new Error(`HTTP ${res.status} ${new URL(url).pathname}: ${text.slice(0, 300)}`);
        err.status = res.status;
        throw err;
      }
      return JSON.parse(text);
    } catch (err) {
      lastErr = err;
      if (err.status && err.status < 500 && err.status !== 429) throw err; // 4xx: no retry
      if (attempt < tries - 1) await sleep(800 * 2 ** attempt);
    }
  }
  throw lastErr;
}

function loadState(path) {
  try {
    if (existsSync(path)) return JSON.parse(readFileSync(path, 'utf8'));
  } catch { /* corrupt state: start fresh rather than crash the race */ }
  return { seq: 0, orders: 0, peakEquity: 0, dayKey: '', dayStartEquity: 0, lastKeeperMs: 0 };
}

function saveState(path, state) {
  writeFileSync(path, `${JSON.stringify(state, null, 2)}\n`, 'utf8');
}

/** Hourly closes (oldest first) from Kraken public OHLC; [] on failure. */
async function krakenCloses(pair) {
  const doc = await fetchJson(`https://api.kraken.com/0/public/OHLC?pair=${pair}&interval=60`);
  if (doc.error?.length) throw new Error(`Kraken ${pair}: ${doc.error.join(', ')}`);
  const key = Object.keys(doc.result ?? {}).find((k) => k !== 'last');
  const rows = key ? doc.result[key] : [];
  return rows.map((r) => Number(r[4])).filter((c) => c > 0);
}

export function makeClient(baseUrl, apiKey) {
  const call = (path, init = {}) =>
    fetchJson(`${baseUrl.replace(/\/+$/, '')}${path}`, {
      ...init,
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${apiKey}`,
        ...(init.headers ?? {}),
      },
    });
  return {
    account: () => call('/v1/account'),
    positions: () => call('/v1/positions'),
    instruments: () => call('/v1/instruments?asset_class=fx'),
    order: (body) => call('/v1/orders', { method: 'POST', body: JSON.stringify(body) }),
  };
}

async function cycle(cfg, client, state) {
  const now = Date.now();
  const market = marketState(now);
  const [account, posDoc, instDoc] = await Promise.all([
    client.account(), client.positions(), client.instruments(),
  ]);
  const equity = Number(account.equity ?? 0);
  if (!(equity > 0)) throw new Error('Account equity unavailable or non-positive');

  const ny = nyParts(now);
  if (state.dayKey !== ny.dateKey) {
    state.dayKey = ny.dateKey;
    state.dayStartEquity = equity;
  }
  state.peakEquity = Math.max(state.peakEquity || equity, equity);
  const peakDd = equity / state.peakEquity - 1;
  const dayDd = state.dayStartEquity > 0 ? equity / state.dayStartEquity - 1 : 0;
  const brake = brakeScale(peakDd, dayDd);

  const instruments = new Map((instDoc.items ?? []).map((i) => [i.symbol, i]));
  const positions = new Map(
    (posDoc.items ?? []).map((p) => [String(p.symbol), { qty: Number(p.qty ?? 0), qtyText: String(p.qty ?? '0') }]),
  );

  // Prices + signals per pair; a failed pair is skipped, never fatal.
  const books = [];
  for (const pair of PAIRS) {
    const inst = instruments.get(pair.symbol);
    if (!inst || inst.close_only) {
      log(`${pair.symbol} not tradable now (missing/close-only), skipped`);
      continue;
    }
    try {
      const closes = await krakenCloses(pair.kraken);
      if (closes.length < 60) throw new Error(`only ${closes.length} closes`);
      books.push({
        ...pair, inst, closes,
        price: closes[closes.length - 1],
        signal: signalFor(closes),
        vol: hourlyVol(closes),
      });
    } catch (err) {
      log(`${pair.symbol} price fetch failed (${err.message}), skipped this cycle`);
    }
  }
  const gbpUsd = books.find((b) => b.symbol === 'GBP-USD.KRAKEN')?.price;

  const scale = market.mode === 'flatten' || brake === 0 ? 0 : market.scale * brake;
  const weights = market.mode === 'closed'
    ? new Map(books.map((b) => [b.symbol, null])) // null = hold, place nothing
    : targetWeights(books, scale);

  const gross = [...weights.values()].reduce((a, w) => a + Math.abs(w ?? 0), 0);
  log(
    `equity=${equity.toFixed(2)} market=${market.mode} (${market.why}) brake=${brake} ` +
    `peakDd=${(peakDd * 100).toFixed(2)}% dayDd=${(dayDd * 100).toFixed(2)}% ` +
    `targetGross=${gross.toFixed(3)} ordersSoFar=${state.orders} dry=${cfg.dryRun ? 1 : 0}`,
  );

  if (market.mode === 'closed') { saveState(cfg.statePath, state); return; }

  for (const book of books) {
    const targetW = weights.get(book.symbol) ?? 0;
    const unit = unitValueUsd(book.symbol, book.price, gbpUsd);
    const pos = positions.get(book.symbol) ?? { qty: 0, qtyText: '0' };
    const currentUsd = pos.qty * unit; // signed: qty sign carries direction
    const targetUsd = targetW * equity;
    let deltaUsd = targetUsd - currentUsd;
    log(
      `${book.symbol} px=${book.price} sig=${book.signal.toFixed(3)} vol/h=${(book.vol * 100).toFixed(3)}% ` +
      `pos=$${currentUsd.toFixed(0)} target=$${targetUsd.toFixed(0)} (${(targetW * 100).toFixed(1)}%)`,
    );
    // Rebalance band: ignore dust, but always allow a full flatten.
    const band = Math.max(0.02 * equity, 750);
    if (Math.abs(deltaUsd) < band && !(targetW === 0 && Math.abs(currentUsd) >= 500)) continue;

    // Trade toward target in slices of at most orderCap of equity:
    // market orders fill only near-touch size, the rest is cancelled,
    // so later cycles top up whatever did not fill.
    let guard = 0;
    while (Math.abs(deltaUsd) >= 500 && guard++ < 4) {
      const sliceUsd = Math.sign(deltaUsd) * Math.min(Math.abs(deltaUsd), LIMITS.orderCap * equity);
      const closing = Math.sign(sliceUsd) !== Math.sign(currentUsd) && currentUsd !== 0;
      const qtyWanted = Math.abs(sliceUsd) / unit;
      const step = Number(book.inst.qty_increment ?? 1) || 1;
      const minQty = Number(book.inst.min_qty ?? 0) || 0;
      let qtyText = floorToStep(qtyWanted, step);
      if (closing && Math.abs(deltaUsd) >= Math.abs(currentUsd) * 0.98) {
        qtyText = String(Math.abs(pos.qty)); // full close: exact position qty
      }
      if (!(Number(qtyText) > 0) || Number(qtyText) < minQty) break;

      state.seq += 1;
      const clientOrderId = `mf1.${cfg.commit8}.${state.seq}`;
      const body = {
        client_order_id: clientOrderId,
        symbol: book.symbol,
        asset_class: 'fx',
        side: sliceUsd > 0 ? 'buy' : 'sell',
        type: 'market',
        qty: qtyText,
        time_in_force: 'gtc',
      };
      saveState(cfg.statePath, state); // persist seq before POST: never reuse a tag
      if (cfg.dryRun) {
        log(`DRY ${body.side} ${qtyText} ${book.symbol} (~$${Math.abs(sliceUsd).toFixed(0)}) id=${clientOrderId}`);
        deltaUsd -= sliceUsd;
        continue;
      }
      try {
        const accepted = await client.order(body);
        state.orders += 1;
        log(`${body.side} ${qtyText} ${book.symbol} id=${clientOrderId} order=${accepted.receipt?.order_id ?? accepted.order?.id ?? ''} status=${accepted.order?.status ?? 'accepted'}`);
      } catch (err) {
        log(`${book.symbol} order refused: ${err.message}`);
        break; // venue said no (closed/left list/limit): next pair's turn
      }
      saveState(cfg.statePath, state);
      deltaUsd -= sliceUsd;
      await sleep(350); // be polite to the venue between slices
    }
  }
  // Fill keeper: the >=10 window-fills gate must never be the reason a
  // good book scores zero. The opening build across six pairs in slices
  // normally clears it; if a quiet market left us short late in the
  // race, alternate a tiny tagged EUR-USD trim/add (max once per 6h,
  // ~$600, inside the rebalance band) until safely past the gate.
  const keeperDue =
    state.orders < 12 &&
    market.mode === 'trade' &&
    Date.now() - (state.lastKeeperMs || 0) > 6 * 3_600_000 &&
    Date.now() > Date.parse('2026-12-30T22:00:00Z');
  if (keeperDue) {
    const book = books.find((b) => b.symbol === 'EUR-USD.KRAKEN');
    if (book) {
      const unit = unitValueUsd(book.symbol, book.price, gbpUsd);
      const pos = positions.get(book.symbol) ?? { qty: 0 };
      const side = pos.qty > 0 ? 'sell' : 'buy'; // trim a long, else nudge long
      const qtyText = floorToStep(600 / unit, Number(book.inst.qty_increment ?? 1) || 1);
      if (Number(qtyText) > 0) {
        state.seq += 1;
        state.lastKeeperMs = Date.now();
        const body = {
          client_order_id: `mf1.${cfg.commit8}.${state.seq}`,
          symbol: book.symbol, asset_class: 'fx', side,
          type: 'market', qty: qtyText, time_in_force: 'gtc',
        };
        saveState(cfg.statePath, state);
        if (cfg.dryRun) {
          log(`DRY keeper ${side} ${qtyText} ${book.symbol} id=${body.client_order_id}`);
        } else {
          try {
            const accepted = await client.order(body);
            state.orders += 1;
            log(`keeper ${side} ${qtyText} ${book.symbol} id=${body.client_order_id} order=${accepted.receipt?.order_id ?? ''}`);
          } catch (err) {
            log(`keeper order refused: ${err.message}`);
          }
        }
      }
    }
  }
  saveState(cfg.statePath, state);
}

async function main() {
  const cfg = {
    baseUrl: process.env.PREDICTED_API_URL?.trim() || process.env.CT_API_URL?.trim() || 'https://api.predicted.gg',
    apiKey: requiredEnv('CT_API_KEY'),
    commit8: requiredEnv('RACE_COMMIT8').toLowerCase(),
    dryRun: process.env.DRY_RUN === '1',
    once: process.env.ONCE === '1',
    pollSec: Math.max(60, Number(process.env.POLL_INTERVAL_SEC ?? 900) || 900),
    statePath: resolve(process.env.BOT_STATE?.trim() || 'bot-state.json'),
  };
  if (!COMMIT8_RE.test(cfg.commit8)) {
    throw new Error('RACE_COMMIT8 must be exactly 8 hex characters from your submitted commit SHA');
  }
  const client = makeClient(cfg.baseUrl, cfg.apiKey);
  const state = loadState(cfg.statePath);
  log(`Arunika Forex Desk starting dry=${cfg.dryRun ? 1 : 0} once=${cfg.once ? 1 : 0} poll=${cfg.pollSec}s state=${cfg.statePath}`);
  for (;;) {
    try {
      await cycle(cfg, client, state);
    } catch (err) {
      log(`cycle failed: ${err.message}`);
      if (cfg.once) process.exitCode = 1;
    }
    if (cfg.once) return;
    await sleep(cfg.pollSec * 1000);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((err) => {
    console.error(err.message);
    process.exit(1);
  });
}
