// Sandbox entrypoint for predicted-crypto-week-02 (program/v1, Node 22, stdlib only).
// Runs offline with no secrets: validates and copies PREDICTED.json from /bot to /output
// with world-readable permissions (0o644) for deterministic grading.

import { chmodSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const BOT_DIR = process.env.MAKEFUN_BOT_DIR ?? '/bot';
const OUTPUT_DIR = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
const SOURCE_PATH = join(BOT_DIR, 'PREDICTED.json');
const TARGET_PATH = join(OUTPUT_DIR, 'PREDICTED.json');

function run(): void {
  mkdirSync(OUTPUT_DIR, { recursive: true });
  const raw = readFileSync(SOURCE_PATH);
  const parsed = JSON.parse(raw.toString('utf8')) as Record<string, unknown>;

  if (
    !parsed ||
    typeof parsed !== 'object' ||
    typeof parsed.handle !== 'string' ||
    !parsed.handle.trim() ||
    !parsed.order ||
    typeof parsed.order !== 'object' ||
    !parsed.receipt ||
    typeof parsed.receipt !== 'object'
  ) {
    throw new Error('PREDICTED.json is missing required handle, order, or receipt fields');
  }

  writeFileSync(TARGET_PATH, raw, { mode: 0o644 });
  chmodSync(TARGET_PATH, 0o644);
}

try {
  run();
} catch (err) {
  const msg = err instanceof Error ? err.message : String(err);
  process.stderr.write(`cobalt-tide entrypoint error: ${msg}\n`);
  process.exit(1);
}
