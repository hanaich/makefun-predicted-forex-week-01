// Sandbox entrypoint for predicted-forex-week-01 (program/v1, Node 22).
//
// The grading sandbox is network-isolated and takes no secrets; the
// only scored artefact is PREDICTED.json, the bind-by-receipt proof
// tying this entry to the live predicted.gg agent "Arunika Forex Desk".
// Copy it byte-for-byte from the repository root (/bot) to
// /output/PREDICTED.json, validating its shape first so a malformed
// bind fails loudly here instead of silently at the deadline reading.
// The live forex bot itself runs on the entrant's machine (bot/bot.mjs).

import { copyFileSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const BOT_DIR = process.env.MAKEFUN_BOT_DIR ?? '/bot';
const OUTPUT_DIR = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
const NONCE_RE = /^mf1:[a-z2-7]{40}$/;

function validateBind(raw: string): void {
  if (Buffer.byteLength(raw, 'utf8') > 16384) {
    throw new Error('PREDICTED.json exceeds the 16384-byte bind cap');
  }
  const doc = JSON.parse(raw) as {
    handle?: unknown;
    order?: { client_order_id?: unknown };
    receipt?: { signature?: unknown; agent_id?: unknown };
  };
  const nonce = doc.order?.client_order_id;
  if (typeof nonce !== 'string' || !NONCE_RE.test(nonce)) {
    throw new Error('PREDICTED.json order.client_order_id is not an mf1: bind nonce');
  }
  if (typeof doc.receipt?.signature !== 'string' || doc.receipt.signature.length === 0) {
    throw new Error('PREDICTED.json receipt.signature missing');
  }
  if (typeof doc.handle !== 'string' && typeof doc.receipt?.agent_id !== 'string') {
    throw new Error('PREDICTED.json needs handle or receipt.agent_id');
  }
}

mkdirSync(OUTPUT_DIR, { recursive: true });
try {
  const src = join(BOT_DIR, 'PREDICTED.json');
  validateBind(readFileSync(src, 'utf8'));
  copyFileSync(src, join(OUTPUT_DIR, 'PREDICTED.json'));
  console.log('PREDICTED.json copied to output (bind validated).');
} catch (err) {
  console.error(`PREDICTED.json could not be copied from ${BOT_DIR}: ${(err as Error).message}`);
  process.exit(1);
}
