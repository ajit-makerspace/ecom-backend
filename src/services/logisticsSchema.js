import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import db from '../config/db.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const MIGRATION_FILE = path.resolve(__dirname, '../scripts/migrations_20261204_logistics.sql');

let ensurePromise = null;

/**
 * Applies the idempotent logistics migration once per process.
 * Everything that reads/writes logistics tables awaits this first.
 */
export function ensureLogisticsSchema() {
  if (!ensurePromise) {
    ensurePromise = (async () => {
      const sql = await fs.readFile(MIGRATION_FILE, 'utf8');
      const client = await db.pool.connect();
      try {
        // Serialise concurrent boots (several processes / test workers)
        await client.query('SELECT pg_advisory_lock(864201204)');
        await client.query(sql);
      } finally {
        await client.query('SELECT pg_advisory_unlock(864201204)').catch(() => {});
        client.release();
      }
    })().catch((err) => {
      console.error('[Logistics] Schema migration error:', {
        code: err?.code,
        message: err?.message,
        detail: err?.detail,
        position: err?.position,
      });
      ensurePromise = null;
      throw err;
    });
  }
  return ensurePromise;
}

export default { ensureLogisticsSchema };
