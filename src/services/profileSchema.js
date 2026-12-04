import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import db from '../config/db.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const MIGRATION_FILE = path.resolve(__dirname, '../scripts/migrations_20261205_profile.sql');

let ensurePromise = null;

/** Applies the idempotent profile (GST / address) migration once per process. */
export function ensureProfileSchema() {
  if (!ensurePromise) {
    ensurePromise = (async () => {
      const sql = await fs.readFile(MIGRATION_FILE, 'utf8');
      const client = await db.pool.connect();
      try {
        await client.query('SELECT pg_advisory_lock(864201205)');
        await client.query(sql);
      } finally {
        await client.query('SELECT pg_advisory_unlock(864201205)').catch(() => {});
        client.release();
      }
    })().catch((err) => {
      console.error('[Profile] Schema migration error:', err?.message);
      ensurePromise = null;
      throw err;
    });
  }
  return ensurePromise;
}

export default { ensureProfileSchema };
