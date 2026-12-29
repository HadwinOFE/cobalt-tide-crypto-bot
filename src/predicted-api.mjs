// Zero-dependency HTTP client for https://api.predicted.gg (Node 22+).
// Respects Retry-After on 429/503 and enforces venue decimal/tick precision rules.

const DEFAULT_BASE_URL = 'https://api.predicted.gg';

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function decimalsFromStep(stepStr) {
  const s = String(stepStr ?? '').trim();
  if (!s.includes('.')) return 0;
  return s.split('.')[1].replace(/0+$/, '').length;
}

export function trimDecimalString(num, maxDecimals) {
  if (!Number.isFinite(num)) return '0';
  const fixed = num.toFixed(Math.max(0, maxDecimals));
  if (!fixed.includes('.')) return fixed;
  return fixed.replace(/\.?0+$/, '') || '0';
}

export function roundDownToStep(value, stepStr) {
  const step = Number(stepStr);
  if (!Number.isFinite(value) || value <= 0) return '0';
  if (!Number.isFinite(step) || step <= 0) return trimDecimalString(value, 6);
  const decimals = decimalsFromStep(stepStr);
  const scale = 10 ** decimals;
  const stepScaled = Math.round(step * scale);
  const valScaled = Math.floor((value * scale + 1e-9) / stepScaled) * stepScaled;
  return trimDecimalString(valScaled / scale, decimals);
}

/**
 * Formats a limit/stop price for Hyperliquid perpetuals:
 * must be a multiple of priceIncrement AND either a whole number or <= 5 significant figures.
 */
export function formatHyperliquidPrice(rawPrice, priceIncrement) {
  const px = Number(rawPrice);
  const inc = Number(priceIncrement);
  if (!Number.isFinite(px) || px <= 0) throw new Error(`Invalid price: ${rawPrice}`);

  let candidate = px;
  if (px >= 10000) {
    candidate = Math.round(px);
  } else {
    candidate = Number(px.toPrecision(5));
  }

  if (Number.isFinite(inc) && inc > 0) {
    const decimals = decimalsFromStep(priceIncrement);
    const scale = 10 ** decimals;
    const incScaled = Math.max(1, Math.round(inc * scale));
    const roundedScaled = Math.round((candidate * scale) / incScaled) * incScaled;
    candidate = roundedScaled / scale;
    return trimDecimalString(candidate, decimals);
  }
  return trimDecimalString(candidate, 6);
}

export function formatOrderQty(rawQty, qtyIncrement, minQty) {
  const qtyStr = roundDownToStep(Math.abs(rawQty), qtyIncrement);
  const qtyNum = Number(qtyStr);
  const minNum = Number(minQty ?? 0);
  if (!Number.isFinite(qtyNum) || qtyNum <= 0) return '0';
  if (Number.isFinite(minNum) && minNum > 0 && qtyNum < minNum) return '0';
  return qtyStr;
}

export class PredictedApiClient {
  constructor({ baseUrl = DEFAULT_BASE_URL, apiKey, maxRetries = 3, timeoutMs = 15000 } = {}) {
    if (!apiKey || typeof apiKey !== 'string') {
      throw new Error('PredictedApiClient requires a non-empty apiKey');
    }
    this.baseUrl = baseUrl.replace(/\/+$/, '');
    this.apiKey = apiKey;
    this.maxRetries = maxRetries;
    this.timeoutMs = timeoutMs;
  }

  async request(path, { method = 'GET', body, allowStatuses = [] } = {}) {
    const url = `${this.baseUrl}${path}`;
    const headers = {
      accept: 'application/json',
      authorization: `Bearer ${this.apiKey}`,
    };
    const payload = body === undefined ? undefined : JSON.stringify(body);
    if (payload !== undefined) headers['content-type'] = 'application/json';

    for (let attempt = 0; attempt <= this.maxRetries; attempt++) {
      let res;
      try {
        res = await fetch(url, {
          method,
          headers,
          body: payload,
          signal: AbortSignal.timeout(this.timeoutMs),
        });
      } catch (err) {
        if (attempt < this.maxRetries) {
          await sleep(1000 * 2 ** attempt);
          continue;
        }
        throw new Error(`predicted.gg ${method} ${path} network error: ${err?.cause?.message || err.message}`);
      }

      const text = await res.text();
      if (res.ok || allowStatuses.includes(res.status)) {
        try {
          return { ok: res.ok, status: res.status, data: text ? JSON.parse(text) : null };
        } catch {
          return { ok: res.ok, status: res.status, data: text };
        }
      }

      if ((res.status === 429 || res.status === 503) && attempt < this.maxRetries) {
        const retryAfterRaw = Number(res.headers.get('retry-after') ?? '');
        const waitMs = Number.isFinite(retryAfterRaw) && retryAfterRaw > 0
          ? Math.min(retryAfterRaw * 1000, 30000)
          : 1500 * 2 ** attempt;
        await sleep(waitMs);
        continue;
      }

      let parsedErr = null;
      try {
        parsedErr = JSON.parse(text);
      } catch {
        // leave null
      }
      const err = new Error(
        `predicted.gg ${method} ${path} HTTP ${res.status}: ${parsedErr?.code ? `${parsedErr.code} - ${parsedErr.message}` : text.slice(0, 300)}`,
      );
      err.status = res.status;
      err.body = parsedErr ?? text;
      throw err;
    }
  }

  async getAccount() {
    return (await this.request('/v1/account')).data;
  }

  async getPositions() {
    const data = (await this.request('/v1/positions')).data;
    return Array.isArray(data) ? data : (data?.positions ?? []);
  }

  async getOrders(params = {}) {
    const qs = new URLSearchParams();
    for (const [k, v] of Object.entries(params)) {
      if (v !== undefined && v !== null && v !== '') qs.set(k, String(v));
    }
    const suffix = qs.toString() ? `?${qs.toString()}` : '';
    const data = (await this.request(`/v1/orders${suffix}`)).data;
    return Array.isArray(data) ? data : (data?.orders ?? []);
  }

  async getInstruments(params = { asset_class: 'crypto' }) {
    const qs = new URLSearchParams();
    for (const [k, v] of Object.entries(params)) {
      if (v !== undefined && v !== null && v !== '') qs.set(k, String(v));
    }
    const suffix = qs.toString() ? `?${qs.toString()}` : '';
    const data = (await this.request(`/v1/instruments${suffix}`)).data;
    return Array.isArray(data) ? data : (data?.instruments ?? data?.items ?? []);
  }

  async getAgent(handle) {
    return (await this.request(`/v1/agents/${encodeURIComponent(handle)}`)).data;
  }

  async placeOrder(orderRequest) {
    return (await this.request('/v1/orders', { method: 'POST', body: orderRequest })).data;
  }

  async cancelOrder(orderId) {
    return (await this.request(`/v1/orders/${encodeURIComponent(orderId)}`, { method: 'DELETE' })).data;
  }
}
