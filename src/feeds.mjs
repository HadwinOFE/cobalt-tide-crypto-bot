// Multi-source live crypto market data fetcher (Node 22+, stdlib only).
// Primary: Hyperliquid public API (mark/oracle price, hourly funding, 24h volume, 15m & 1h candles).
// Secondary fallback: Gate.io public spot ticker/candle API for spot price cross-checking.

const HYPERLIQUID_INFO_URL = 'https://api.hyperliquid.xyz/info';
const GATEIO_TICKERS_URL = 'https://api.gateio.ws/api/v4/spot/tickers';

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function hlPost(body, timeoutMs = 12000) {
  const res = await fetch(HYPERLIQUID_INFO_URL, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json' },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) {
    const txt = await res.text();
    throw new Error(`Hyperliquid HTTP ${res.status}: ${txt.slice(0, 200)}`);
  }
  return res.json();
}

function normalizeCandles(raw) {
  if (!Array.isArray(raw)) return [];
  return raw
    .map((c) => ({
      t: Number(c.t),
      T: Number(c.T),
      o: Number(c.o),
      h: Number(c.h),
      l: Number(c.l),
      c: Number(c.c),
      v: Number(c.v),
    }))
    .filter((c) => Number.isFinite(c.c) && c.c > 0 && Number.isFinite(c.t))
    .sort((a, b) => a.t - b.t);
}

/**
 * Fetches live metadata (markPx, midPx, funding, dayNtlVlm, openInterest) for all Hyperliquid perps.
 * Returns Map<coin, ctx>.
 */
export async function fetchHyperliquidUniverse() {
  const data = await hlPost({ type: 'metaAndAssetCtxs' });
  const universe = data?.[0]?.universe ?? [];
  const ctxs = data?.[1] ?? [];
  const map = new Map();

  for (let i = 0; i < universe.length; i++) {
    const meta = universe[i];
    const ctx = ctxs[i];
    if (!meta?.name || !ctx) continue;
    const markPx = Number(ctx.markPx ?? ctx.midPx);
    const oraclePx = Number(ctx.oraclePx ?? markPx);
    const midPx = Number(ctx.midPx ?? markPx);
    const fundingHourly = Number(ctx.funding ?? 0);
    const dayNtlVlm = Number(ctx.dayNtlVlm ?? 0);
    const openInterest = Number(ctx.openInterest ?? 0);
    const prevDayPx = Number(ctx.prevDayPx ?? markPx);
    if (!Number.isFinite(markPx) || markPx <= 0) continue;

    map.set(meta.name.toUpperCase(), {
      coin: meta.name.toUpperCase(),
      szDecimals: Number(meta.szDecimals ?? 4),
      maxLeverage: Number(meta.maxLeverage ?? 5),
      markPx,
      oraclePx,
      midPx,
      prevDayPx,
      fundingHourly: Number.isFinite(fundingHourly) ? fundingHourly : 0,
      dayNtlVlm: Number.isFinite(dayNtlVlm) ? dayNtlVlm : 0,
      openInterestUsd: Number.isFinite(openInterest) ? openInterest * markPx : 0,
    });
  }
  return map;
}

export async function fetchHyperliquidCandles(coin, interval, lookbackHours) {
  const now = Date.now();
  const startTime = now - lookbackHours * 3600_000;
  const raw = await hlPost({
    type: 'candleSnapshot',
    req: { coin: coin.toUpperCase(), interval, startTime, endTime: now },
  });
  return normalizeCandles(raw);
}

/**
 * Fallback spot ticker map from Gate.io in case Hyperliquid is temporarily unreachable.
 */
export async function fetchGateSpotTickers() {
  const res = await fetch(GATEIO_TICKERS_URL, {
    headers: { accept: 'application/json' },
    signal: AbortSignal.timeout(10000),
  });
  if (!res.ok) throw new Error(`Gate.io HTTP ${res.status}`);
  const arr = await res.json();
  const out = new Map();
  if (Array.isArray(arr)) {
    for (const row of arr) {
      const pair = String(row.currency_pair ?? '');
      if (!pair.endsWith('_USDT')) continue;
      const coin = pair.slice(0, -5).toUpperCase();
      const last = Number(row.last);
      const quoteVol = Number(row.quote_volume ?? 0);
      if (Number.isFinite(last) && last > 0) {
        out.set(coin, { coin, spotPx: last, quoteVolUsd: quoteVol });
      }
    }
  }
  return out;
}

/**
 * Loads full market snapshots (metadata + 15m/1h candles) for the target coins.
 * Fetches candles in small sequential batches to stay gentle on Hyperliquid rate limits.
 */
export async function fetchMarketSnapshots(targetCoins, { candle15mHours = 18, candle1hHours = 48 } = {}) {
  let universe;
  try {
    universe = await fetchHyperliquidUniverse();
  } catch (err) {
    const fallback = await fetchGateSpotTickers().catch(() => new Map());
    return { source: 'gateio-fallback', error: err.message, universe: new Map(), snapshots: [], fallback };
  }

  const coins = targetCoins
    .map((c) => c.toUpperCase())
    .filter((c) => universe.has(c));

  const snapshots = [];
  const batchSize = 4;
  for (let i = 0; i < coins.length; i += batchSize) {
    const batch = coins.slice(i, i + batchSize);
    const results = await Promise.all(
      batch.map(async (coin) => {
        try {
          const [candles15m, candles1h] = await Promise.all([
            fetchHyperliquidCandles(coin, '15m', candle15mHours),
            fetchHyperliquidCandles(coin, '1h', candle1hHours),
          ]);
          return {
            ...universe.get(coin),
            perpSymbol: `${coin}-PERP.HYPERLIQUID`,
            spotSymbol: `${coin}-USD`,
            candles15m,
            candles1h,
          };
        } catch (err) {
          return null;
        }
      }),
    );
    for (const item of results) {
      if (item && item.candles15m.length >= 24 && item.candles1h.length >= 20) {
        snapshots.push(item);
      }
    }
    if (i + batchSize < coins.length) await sleep(180);
  }

  return { source: 'hyperliquid', error: null, universe, snapshots, fallback: null };
}
