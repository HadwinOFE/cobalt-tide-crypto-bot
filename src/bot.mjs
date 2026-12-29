// Cobalt Tide Crypto — Live 24/7 paper-trading runner for predicted.gg.
// Tags every race order with client_order_id = mf1.<commit8>.<n> (asset_class: "crypto").
// Supports --dry-run (no live orders) and --once (single cycle then exit).

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { PredictedApiClient, formatOrderQty } from './predicted-api.mjs';
import { fetchMarketSnapshots } from './feeds.mjs';
import { DEFAULT_CONFIG, buildTargetPortfolio, evaluateDayGovernor } from './strategy.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const BOT_ROOT = resolve(__dirname, '..');

const args = new Set(process.argv.slice(2));
const DRY_RUN = args.has('--dry-run');
const RUN_ONCE = args.has('--once');
const INTERVAL_MS = Number(process.env.POLL_INTERVAL_MS ?? '90000');

function loadEnvFile(filePath) {
  if (!filePath || !existsSync(filePath)) return;
  for (const line of readFileSync(filePath, 'utf8').split(/\r?\n/)) {
    const m = line.match(/^([A-Z0-9_]+)=(.*)$/);
    if (m && !process.env[m[1]]) process.env[m[1]] = m[2].trim();
  }
}

function loadState(stateFile) {
  if (existsSync(stateFile)) {
    try {
      return JSON.parse(readFileSync(stateFile, 'utf8'));
    } catch {
      // fall through to fresh state
    }
  }
  return {
    orderSeq: 0,
    utcDayKey: null,
    utcDayOpenEquity: null,
    haltedDay: null,
    haltReason: null,
    positionsMeta: {},
    lastCycleAt: null,
  };
}

function saveState(stateFile, state) {
  mkdirSync(dirname(stateFile), { recursive: true });
  writeFileSync(stateFile, `${JSON.stringify(state, null, 2)}\n`, 'utf8');
}

function utcDayString(date = new Date()) {
  return date.toISOString().slice(0, 10);
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function log(level, msg, extra) {
  const ts = new Date().toISOString();
  const suffix = extra !== undefined ? ` ${JSON.stringify(extra)}` : '';
  console.log(`[${ts}] [${level}] ${msg}${suffix}`);
}

async function runCycle({ api, perpInstruments, state, stateFile, commit8, cfg }) {
  const account = await api.getAccount();
  const positions = await api.getPositions();
  const equity = Number(account.equity ?? 0);
  if (!Number.isFinite(equity) || equity <= 0) {
    throw new Error(`Invalid account equity: ${account.equity}`);
  }

  const dayKey = utcDayString();
  if (state.utcDayKey !== dayKey || !Number.isFinite(state.utcDayOpenEquity) || state.utcDayOpenEquity <= 0) {
    state.utcDayKey = dayKey;
    state.utcDayOpenEquity = equity;
    if (state.haltedDay && state.haltedDay !== dayKey) {
      state.haltedDay = null;
      state.haltReason = null;
    }
    log('INFO', `New UTC day ${dayKey}, day open equity=$${equity.toFixed(2)}`);
  }

  const dayReturnPct = (equity - state.utcDayOpenEquity) / state.utcDayOpenEquity;
  const governor = evaluateDayGovernor(dayReturnPct, state, dayKey, cfg);

  const targetCoins = perpInstruments.map((inst) => inst.symbol.split('-')[0].toUpperCase());
  const marketData = await fetchMarketSnapshots(targetCoins);
  if (marketData.snapshots.length === 0) {
    log('WARN', `No Hyperliquid snapshots available (source=${marketData.source}, err=${marketData.error || 'empty'})`);
    return;
  }

  const { signals, targets, exitReasons, updatedMeta } = buildTargetPortfolio({
    snapshots: marketData.snapshots,
    positions,
    equity,
    governor,
    positionsMeta: state.positionsMeta,
    cfg,
  });
  state.positionsMeta = updatedMeta;
  state.lastCycleAt = new Date().toISOString();

  const topSignals = [...signals]
    .sort((a, b) => Math.abs(b.score) - Math.abs(a.score))
    .slice(0, 6)
    .map((s) => `${s.coin}:${s.score >= 0 ? '+' : ''}${s.score.toFixed(2)}(v=${(s.dailyVolEst * 100).toFixed(1)}%,f=${(s.fundingHourly * 1e4).toFixed(1)}bp${s.skipTag ? `,${s.skipTag}` : ''})`);

  log(
    'INFO',
    `equity=$${equity.toFixed(2)} dayPnL=${(dayReturnPct * 100).toFixed(2)}% gov=${governor.mode} openPos=${positions.length} top=[${topSignals.join(', ')}]`,
  );

  const instMap = new Map(perpInstruments.map((i) => [i.symbol, i]));
  const snapMap = new Map(marketData.snapshots.map((s) => [s.perpSymbol, s]));
  const posMap = new Map(positions.map((p) => [p.symbol, p]));
  const maxOrderNotional = equity * cfg.maxOrderEquityFraction;

  // Build ordered actions: exits/reductions first to free margin, then entries/adds
  const planned = [];
  for (const [symbol, targetWeight] of targets.entries()) {
    const inst = instMap.get(symbol);
    const snap = snapMap.get(symbol);
    if (!inst || !snap) continue;

    const pos = posMap.get(symbol);
    const curQty = Number(pos?.qty ?? 0);
    const markPx = snap.markPx;
    const curNotional = curQty * markPx;
    const targetNotional = targetWeight * equity;
    const deltaNotional = targetNotional - curNotional;

    if (targetWeight === 0 && Math.abs(curQty) > 0) {
      planned.push({
        priority: 0,
        symbol,
        side: curQty > 0 ? 'sell' : 'buy',
        qty: String(pos.qty).replace(/^-/, ''),
        position_effect: 'close',
        notionalUsd: Math.abs(curNotional),
        reason: exitReasons.get(symbol) || 'exit',
      });
      continue;
    }

    // Skip small drift adjustments
    if (Math.abs(deltaNotional) < Math.max(cfg.minOrderNotionalUsd, equity * cfg.rebalanceDeadbandPct)) {
      continue;
    }

    const isReducing = (curQty > 0 && deltaNotional < 0) || (curQty < 0 && deltaNotional > 0);
    const orderNotional = Math.min(Math.abs(deltaNotional), maxOrderNotional);
    const rawQty = orderNotional / markPx;
    const qtyStr = formatOrderQty(rawQty, inst.qty_increment, inst.min_qty);
    if (qtyStr === '0') continue;

    planned.push({
      priority: isReducing ? 1 : 2,
      symbol,
      side: deltaNotional > 0 ? 'buy' : 'sell',
      qty: qtyStr,
      position_effect: isReducing ? 'close' : 'open',
      notionalUsd: Number(qtyStr) * markPx,
      reason: isReducing ? 'trim_rebalance' : 'tranche_entry',
    });
  }

  planned.sort((a, b) => a.priority - b.priority);

  if (planned.length === 0) {
    log('INFO', 'No order adjustments needed this cycle.');
  }

  for (const act of planned) {
    if (DRY_RUN) {
      log('DRY-RUN', `Would ${act.side.toUpperCase()} ${act.qty} ${act.symbol} (~$${act.notionalUsd.toFixed(0)}, ${act.position_effect}, ${act.reason})`);
      continue;
    }

    state.orderSeq += 1;
    const clientOrderId = `mf1.${commit8}.${state.orderSeq}`;
    const reqBody = {
      client_order_id: clientOrderId,
      symbol: act.symbol,
      asset_class: 'crypto',
      side: act.side,
      type: 'market',
      qty: act.qty,
      time_in_force: 'gtc',
      position_effect: act.position_effect,
    };

    try {
      const res = await api.placeOrder(reqBody);
      const ord = res?.order ?? res;
      log(
        'ORDER',
        `${clientOrderId} ${act.side.toUpperCase()} ${act.qty} ${act.symbol} -> status=${ord?.status} filled=${ord?.filled_qty ?? '0'} reason=${act.reason}`,
      );
      saveState(stateFile, state);
      await sleep(700);
    } catch (err) {
      log('WARN', `Order failed ${clientOrderId} ${act.symbol}: ${err.message}`);
      saveState(stateFile, state);
    }
  }

  saveState(stateFile, state);
}

async function main() {
  const envFile = process.env.PREDICTED_ENV_FILE?.trim() || join(BOT_ROOT, '..', '.secrets', 'predicted.env');
  loadEnvFile(envFile);

  const apiKey = process.env.CT_API_KEY?.trim();
  if (!apiKey) throw new Error('CT_API_KEY is not set (provide env var or PREDICTED_ENV_FILE)');

  const baseUrl = process.env.PREDICTED_API_URL?.trim() || process.env.CT_API_URL?.trim() || 'https://api.predicted.gg';
  const commit8 = (process.env.COMMIT8?.trim() || '00000000').slice(0, 8).toLowerCase();
  const stateFile = resolve(process.env.STATE_FILE?.trim() || join(BOT_ROOT, '..', '.secrets', 'bot-state.json'));

  const api = new PredictedApiClient({ baseUrl, apiKey });
  const state = loadState(stateFile);

  log('INFO', `Starting Cobalt Tide Crypto bot (dryRun=${DRY_RUN}, once=${RUN_ONCE}, commit8=${commit8}, intervalMs=${INTERVAL_MS})`);

  const allCrypto = await api.getInstruments({ asset_class: 'crypto' });
  const perpInstruments = allCrypto.filter(
    (inst) => inst.tradable !== false && inst.status === 'active' && String(inst.symbol).endsWith('-PERP.HYPERLIQUID'),
  );
  if (perpInstruments.length === 0) {
    throw new Error('No active Hyperliquid crypto perpetual instruments returned by predicted.gg');
  }
  log('INFO', `Loaded ${perpInstruments.length} active crypto perps: ${perpInstruments.map((i) => i.symbol.split('-')[0]).join(', ')}`);

  let consecutiveErrors = 0;
  do {
    try {
      await runCycle({ api, perpInstruments, state, stateFile, commit8, cfg: DEFAULT_CONFIG });
      consecutiveErrors = 0;
    } catch (err) {
      consecutiveErrors += 1;
      const backoffMs = Math.min(180_000, 5000 * 2 ** Math.min(consecutiveErrors, 5));
      log('ERROR', `Cycle error (#${consecutiveErrors}): ${err.message}. Backing off ${backoffMs}ms`);
      if (RUN_ONCE) process.exit(1);
      await sleep(backoffMs);
      continue;
    }
    if (!RUN_ONCE) {
      await sleep(INTERVAL_MS);
    }
  } while (!RUN_ONCE);
}

main().catch((err) => {
  log('FATAL', err.message);
  process.exit(1);
});
