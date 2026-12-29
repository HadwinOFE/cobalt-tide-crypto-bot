// Cobalt Tide Crypto — MPPM(gamma=10) Volatility-Scaled Multi-Perp Trend & Funding Strategy.
// Designed specifically for predicted-crypto-week-02:
// - Rewards steady daily excess return and harshly penalizes daily variance (gamma=10)
// - Avoids liquidation at all costs (max gross leverage <= 1.6x, far below the 5x cap)
// - Uses UTC calendar-day profit banking & drawdown circuit breakers aligned to scoring splits

export const DEFAULT_CONFIG = {
  maxPositions: 3,
  maxGrossLeverage: 1.6,
  maxSinglePositionWeight: 0.62,
  maxOrderEquityFraction: 0.20, // strictly under predicted.gg's 25% per-order size_cap
  minOrderNotionalUsd: 600,
  minDayVolumeUsd: 8_000_000,
  entryScoreThreshold: 0.42,
  exitScoreThreshold: 0.10,
  targetDailyVol: 0.016, // ~1.6% daily portfolio vol target for steady MPPM(gamma=10)
  stopLossMinPct: 0.014,
  stopLossMaxPct: 0.025,
  stopLossAtrMult: 1.75,
  trailingActivatePct: 0.016,
  trailingDrawdownPct: 0.007,
  trailingTightPct: 0.0045,
  // UTC calendar-day governor thresholds
  dayProfitLock1Pct: 0.028,
  dayProfitBank2Pct: 0.048,
  dayLossBrake1Pct: -0.014,
  dayLossStop2Pct: -0.024,
  rebalanceDeadbandPct: 0.04, // skip tiny adjustments under 4% of equity
  minFillsTarget: 14,
  fundingCrowdThreshold: 0.00025, // 0.025%/hr (~219% annualized)
  rsiOverbought: 80,
  rsiOversold: 20,
};

export function ema(values, period) {
  if (!values.length) return [];
  const k = 2 / (period + 1);
  const out = new Array(values.length);
  out[0] = values[0];
  for (let i = 1; i < values.length; i++) {
    out[i] = values[i] * k + out[i - 1] * (1 - k);
  }
  return out;
}

export function computeAtrPct(candles, period = 14) {
  if (candles.length < 2) return 0.01;
  const trs = [];
  for (let i = 1; i < candles.length; i++) {
    const prevClose = candles[i - 1].c;
    const tr = Math.max(
      candles[i].h - candles[i].l,
      Math.abs(candles[i].h - prevClose),
      Math.abs(candles[i].l - prevClose),
    );
    trs.push(tr / prevClose);
  }
  const slice = trs.slice(-period);
  const avg = slice.reduce((a, b) => a + b, 0) / slice.length;
  return Math.max(avg, 0.002);
}

export function computeRsi(closes, period = 14) {
  if (closes.length < period + 1) return 50;
  let gains = 0;
  let losses = 0;
  for (let i = closes.length - period; i < closes.length; i++) {
    const diff = closes[i] - closes[i - 1];
    if (diff >= 0) gains += diff;
    else losses -= diff;
  }
  if (losses === 0) return 100;
  const rs = gains / losses;
  return 100 - 100 / (1 + rs);
}

function clamp(v, lo, hi) {
  return Math.max(lo, Math.min(hi, v));
}

/**
 * Scores a single perpetual market snapshot on a [-1, +1] scale.
 */
export function scoreMarket(snap, cfg = DEFAULT_CONFIG) {
  const c15 = snap.candles15m;
  const c1h = snap.candles1h;
  const closes15 = c15.map((x) => x.c);
  const closes1h = c1h.map((x) => x.c);
  const price = snap.markPx || closes15[closes15.length - 1];

  const ema15Fast = ema(closes15, 12);
  const ema15Slow = ema(closes15, 48);
  const ema1hFast = ema(closes1h, 8);
  const ema1hSlow = ema(closes1h, 24);

  const last15Fast = ema15Fast[ema15Fast.length - 1];
  const prev15Fast = ema15Fast[Math.max(0, ema15Fast.length - 5)];
  const last15Slow = ema15Slow[ema15Slow.length - 1];
  const last1hFast = ema1hFast[ema1hFast.length - 1];
  const last1hSlow = ema1hSlow[ema1hSlow.length - 1];

  const spread15 = (last15Fast - last15Slow) / last15Slow;
  const slope15 = (last15Fast - prev15Fast) / prev15Fast;
  const spread1h = (last1hFast - last1hSlow) / last1hSlow;

  const atr1hPct = computeAtrPct(c1h, 14);
  const dailyVolEst = clamp(atr1hPct * Math.sqrt(24), 0.012, 0.18);

  const px6hAgo = closes1h[Math.max(0, closes1h.length - 7)];
  const px24hAgo = closes1h[Math.max(0, closes1h.length - 25)];
  const ret6h = (price - px6hAgo) / px6hAgo;
  const ret24h = (price - px24hAgo) / px24hAgo;

  // Donchian position over last 20 hourly bars in [-1, +1]
  const donSlice = c1h.slice(-20);
  const hi20 = Math.max(...donSlice.map((x) => x.h));
  const lo20 = Math.min(...donSlice.map((x) => x.l));
  const donPos = hi20 > lo20 ? ((price - lo20) / (hi20 - lo20)) * 2 - 1 : 0;

  const rsi15 = computeRsi(closes15, 14);

  const trend15Norm = clamp(spread15 / (atr1hPct * 1.6), -1, 1);
  const slope15Norm = clamp(slope15 / (atr1hPct * 0.9), -1, 1);
  const trend1hNorm = clamp(spread1h / (atr1hPct * 2.2), -1, 1);
  const momNorm = clamp((ret6h + 0.45 * ret24h) / (atr1hPct * 3.0), -1, 1);

  let rawScore =
    0.26 * trend15Norm +
    0.16 * slope15Norm +
    0.24 * trend1hNorm +
    0.22 * momNorm +
    0.12 * donPos;

  // Funding carry adjustment: slightly penalize crowded longs/shorts paying extreme funding
  const funding = snap.fundingHourly ?? 0;
  let fundingAdj = 0;
  if (Math.abs(funding) > cfg.fundingCrowdThreshold) {
    fundingAdj = clamp(-funding / (cfg.fundingCrowdThreshold * 4), -0.25, 0.25);
    rawScore += fundingAdj;
  }

  // Overextension filter: avoid chasing extreme RSI spikes
  let rsiBlocked = false;
  if (rawScore > 0 && rsi15 > cfg.rsiOverbought) {
    rawScore *= 0.35;
    rsiBlocked = true;
  } else if (rawScore < 0 && rsi15 < cfg.rsiOversold) {
    rawScore *= 0.35;
    rsiBlocked = true;
  }

  const score = clamp(rawScore, -1, 1);
  const volumeEligible = (snap.dayNtlVlm ?? 0) >= cfg.minDayVolumeUsd;
  const skipTag = !volumeEligible ? 'low_vol' : rsiBlocked ? 'rsi_ext' : null;

  return {
    coin: snap.coin,
    symbol: snap.perpSymbol,
    markPx: price,
    dayNtlVlm: snap.dayNtlVlm ?? 0,
    fundingHourly: funding,
    atr1hPct,
    dailyVolEst,
    rsi15,
    ret6h,
    ret24h,
    donPos,
    score,
    fundingAdj,
    rsiBlocked,
    volumeEligible,
    skipTag,
  };
}

/**
 * Evaluates UTC calendar-day risk governor state.
 */
export function evaluateDayGovernor(dayReturnPct, state, utcDayKey, cfg = DEFAULT_CONFIG) {
  if (state.haltedDay === utcDayKey) {
    return { mode: 'HALTED', exposureMult: 0, tightTrail: true, reason: state.haltReason || 'day_halted' };
  }
  if (dayReturnPct >= cfg.dayProfitBank2Pct) {
    state.haltedDay = utcDayKey;
    state.haltReason = `profit_banked_${(dayReturnPct * 100).toFixed(2)}pct`;
    return { mode: 'BANKED', exposureMult: 0, tightTrail: true, reason: state.haltReason };
  }
  if (dayReturnPct <= cfg.dayLossStop2Pct) {
    state.haltedDay = utcDayKey;
    state.haltReason = `day_stop_${(dayReturnPct * 100).toFixed(2)}pct`;
    return { mode: 'STOPPED', exposureMult: 0, tightTrail: true, reason: state.haltReason };
  }
  if (dayReturnPct >= cfg.dayProfitLock1Pct) {
    return { mode: 'PROFIT_LOCK', exposureMult: 0.45, tightTrail: true, reason: 'lock_gains_half_exposure' };
  }
  if (dayReturnPct <= cfg.dayLossBrake1Pct) {
    return { mode: 'DRAWDOWN_BRAKE', exposureMult: 0.50, tightTrail: true, reason: 'drawdown_brake_half_exposure' };
  }
  return { mode: 'NORMAL', exposureMult: 1.0, tightTrail: false, reason: 'within_bounds' };
}

/**
 * Checks per-position hard stop-loss and trailing take-profit.
 */
export function checkPositionExit(pos, signal, meta, governor, cfg = DEFAULT_CONFIG) {
  const qty = Number(pos.qty ?? 0);
  if (!qty) return { exit: false };
  const sideSign = qty > 0 ? 1 : -1;
  const entryPx = Number(pos.avg_entry_price ?? pos.entry_price ?? signal.markPx);
  const currentPx = signal.markPx;
  const pnlPct = ((currentPx - entryPx) / entryPx) * sideSign;

  const stopPct = clamp(signal.atr1hPct * cfg.stopLossAtrMult, cfg.stopLossMinPct, cfg.stopLossMaxPct);
  if (pnlPct <= -stopPct) {
    return { exit: true, reason: `hard_stop_${(pnlPct * 100).toFixed(2)}pct` };
  }

  const prevPeakPnl = Number.isFinite(meta?.peakPnlPct) ? meta.peakPnlPct : pnlPct;
  const newPeakPnl = Math.max(prevPeakPnl, pnlPct);
  const trailPct = governor.tightTrail ? cfg.trailingTightPct : cfg.trailingDrawdownPct;
  if (newPeakPnl >= cfg.trailingActivatePct && pnlPct <= newPeakPnl - trailPct) {
    return {
      exit: true,
      peakPnlPct: newPeakPnl,
      reason: `trailing_tp_peak_${(newPeakPnl * 100).toFixed(2)}pct_now_${(pnlPct * 100).toFixed(2)}pct`,
    };
  }

  // Exit if signal meaningfully flips against the position
  if (sideSign > 0 && signal.score <= -cfg.exitScoreThreshold) {
    return { exit: true, peakPnlPct: newPeakPnl, reason: `signal_flip_${signal.score.toFixed(2)}` };
  }
  if (sideSign < 0 && signal.score >= cfg.exitScoreThreshold) {
    return { exit: true, peakPnlPct: newPeakPnl, reason: `signal_flip_${signal.score.toFixed(2)}` };
  }

  return { exit: false, peakPnlPct: newPeakPnl, pnlPct };
}

/**
 * Computes target signed notional weight (fraction of equity) for each tradable perp symbol.
 */
export function buildTargetPortfolio({ snapshots, positions, equity, governor, positionsMeta = {}, cfg = DEFAULT_CONFIG }) {
  const signals = snapshots.map((s) => scoreMarket(s, cfg));
  const signalBySymbol = new Map(signals.map((s) => [s.symbol, s]));
  const targets = new Map();
  const exitReasons = new Map();

  // Flatten everything immediately if day governor halted trading
  if (governor.exposureMult <= 0) {
    for (const pos of positions) {
      if (Math.abs(Number(pos.qty ?? 0)) > 0) {
        targets.set(pos.symbol, 0);
        exitReasons.set(pos.symbol, governor.reason);
      }
    }
    return { signals, targets, exitReasons, updatedMeta: {} };
  }

  const updatedMeta = {};
  const keptSymbols = new Set();

  // 1. Evaluate exits on currently open perp positions
  for (const pos of positions) {
    const qty = Number(pos.qty ?? 0);
    if (!qty) continue;
    const sig = signalBySymbol.get(pos.symbol);
    if (!sig) {
      // Keep position untouched if quote temporarily missing
      continue;
    }
    const check = checkPositionExit(pos, sig, positionsMeta[pos.symbol], governor, cfg);
    if (check.exit) {
      targets.set(pos.symbol, 0);
      exitReasons.set(pos.symbol, check.reason);
    } else {
      keptSymbols.add(pos.symbol);
      updatedMeta[pos.symbol] = { peakPnlPct: check.peakPnlPct };
    }
  }

  // 2. Rank eligible candidates by |score|
  const ranked = signals
    .filter((s) => s.volumeEligible && Math.abs(s.score) >= cfg.entryScoreThreshold)
    .sort((a, b) => Math.abs(b.score) - Math.abs(a.score));

  // Keep existing non-exiting positions first, then fill open slots with strongest new signals
  const selected = [];
  for (const sym of keptSymbols) {
    const sig = signalBySymbol.get(sym);
    if (sig) selected.push(sig);
  }
  for (const cand of ranked) {
    if (selected.length >= cfg.maxPositions) break;
    if (selected.some((s) => s.symbol === cand.symbol)) continue;
    if (cand.rsiBlocked) continue;
    selected.push(cand);
  }

  if (selected.length === 0) {
    return { signals, targets, exitReasons, updatedMeta };
  }

  // 3. Inverse-volatility sizing with strict MPPM(gamma=10) gross leverage cap
  const invVols = selected.map((s) => Math.abs(s.score) / s.dailyVolEst);
  const totalInvVol = invVols.reduce((a, b) => a + b, 0);
  const effectiveGrossCap = cfg.maxGrossLeverage * governor.exposureMult;
  const volTargetGross = (cfg.targetDailyVol * Math.sqrt(selected.length) / (selected.reduce((a, b) => a + b.dailyVolEst, 0) / selected.length)) * governor.exposureMult;
  const desiredGross = Math.min(effectiveGrossCap, Math.max(0.35 * governor.exposureMult, volTargetGross));

  for (let i = 0; i < selected.length; i++) {
    const sig = selected[i];
    const dir = sig.score >= 0 ? 1 : -1;
    // Preserve direction of an existing kept position while we hold it
    const openPos = positions.find((p) => p.symbol === sig.symbol && Math.abs(Number(p.qty ?? 0)) > 0);
    const sideDir = openPos ? (Number(openPos.qty) > 0 ? 1 : -1) : dir;
    const rawWeight = (invVols[i] / totalInvVol) * desiredGross;
    const cappedWeight = clamp(rawWeight, 0, cfg.maxSinglePositionWeight * governor.exposureMult);
    targets.set(sig.symbol, sideDir * cappedWeight);
    if (!updatedMeta[sig.symbol]) {
      updatedMeta[sig.symbol] = { peakPnlPct: 0 };
    }
  }

  // Ensure any open position not in selected is marked exit if not already
  for (const pos of positions) {
    if (Math.abs(Number(pos.qty ?? 0)) > 0 && !targets.has(pos.symbol) && signalBySymbol.has(pos.symbol)) {
      targets.set(pos.symbol, 0);
      exitReasons.set(pos.symbol, 'rotated_out');
    }
  }

  return { signals, targets, exitReasons, updatedMeta };
}
