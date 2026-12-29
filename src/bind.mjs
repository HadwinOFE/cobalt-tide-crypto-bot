// Deterministic bind-by-receipt helper for predicted-crypto-week-02 (Node 22+, stdlib only).
// Places one far-below-touch resting BTC-USD limit buy order carrying client_order_id = mf1:<base32>
// and writes PREDICTED.json at the bot repository root.

import { createHash } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { PredictedApiClient } from './predicted-api.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const BOT_ROOT = resolve(__dirname, '..');
const BASE32_ALPHABET = 'abcdefghijklmnopqrstuvwxyz234567';

function encodeLowerBase32(bytes) {
  let out = '';
  let acc = 0;
  let bits = 0;
  for (const byte of bytes) {
    acc = (acc << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      bits -= 5;
      out += BASE32_ALPHABET[(acc >>> bits) & 31];
    }
  }
  if (bits > 0) out += BASE32_ALPHABET[(acc << (5 - bits)) & 31];
  return out;
}

export function computeBindNonce(slug, makefunAccountId, agentId) {
  const preimage = `makefun predicted bind v1\n${slug}\n${makefunAccountId}\n${agentId}`;
  const digest = createHash('sha256').update(preimage, 'utf8').digest();
  return `mf1:${encodeLowerBase32(digest).slice(0, 40)}`;
}

function loadEnvFile(filePath) {
  if (!filePath || !existsSync(filePath)) return;
  for (const line of readFileSync(filePath, 'utf8').split(/\r?\n/)) {
    const m = line.match(/^([A-Z0-9_]+)=(.*)$/);
    if (m && !process.env[m[1]]) process.env[m[1]] = m[2].trim();
  }
}

function requireEnv(name) {
  const v = process.env[name]?.trim();
  if (!v) throw new Error(`Missing required environment variable: ${name}`);
  return v;
}

async function main() {
  const envFile = process.env.PREDICTED_ENV_FILE?.trim() || join(BOT_ROOT, '..', '.secrets', 'predicted.env');
  loadEnvFile(envFile);

  const baseUrl = process.env.PREDICTED_API_URL?.trim() || process.env.CT_API_URL?.trim() || 'https://api.predicted.gg';
  const apiKey = requireEnv('CT_API_KEY');
  const makefunAccountId = requireEnv('MAKEFUN_ACCOUNT_ID');
  const agentId = requireEnv('PREDICTED_AGENT_ID');
  const handle = requireEnv('PREDICTED_AGENT_HANDLE');
  const slug = process.env.COMPETITION_SLUG?.trim() || 'predicted-crypto-week-02';
  const outPath = resolve(process.env.PREDICTED_OUT?.trim() || join(BOT_ROOT, 'PREDICTED.json'));

  const nonce = computeBindNonce(slug, makefunAccountId, agentId);
  const api = new PredictedApiClient({ baseUrl, apiKey });

  // Place far-below-touch resting limit buy on BTC-USD (never fills, zero impact on fills/asset purity)
  const accepted = await api.placeOrder({
    client_order_id: nonce,
    symbol: 'BTC-USD',
    asset_class: 'crypto',
    side: 'buy',
    type: 'limit',
    qty: '0.0001',
    limit_price: '1',
    time_in_force: 'gtc',
  });

  if (!accepted || !accepted.order || !accepted.receipt) {
    throw new Error('Unexpected POST /v1/orders response: expected { order, receipt }');
  }

  const record = {
    handle,
    order: accepted.order,
    receipt: accepted.receipt,
  };
  writeFileSync(outPath, `${JSON.stringify(record, null, 2)}\n`, 'utf8');
  console.log(`Bound @${handle} (${agentId}) nonce=${nonce} order=${accepted.receipt.order_id} -> ${outPath}`);
}

main().catch((err) => {
  console.error(`bind failed: ${err.message}`);
  process.exit(1);
});
