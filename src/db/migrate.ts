import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { logger } from '../config/logger.js';
import { pool } from './client.js';

// ── Migration Runner ──

const MIGRATIONS_DIR = fileURLToPath(new URL('./migrations', import.meta.url));

/**
 * Applies ordered SQL migrations inside a single transaction per file and records
 * applied filenames in `schema_migrations` for idempotent repeated execution.
 */
async function runMigrations(): Promise<void> {
  const client = await pool.connect();

  try {
    await client.query(`
      CREATE TABLE IF NOT EXISTS schema_migrations (
        filename VARCHAR(255) PRIMARY KEY,
        applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
    `);

    const files = (await readdir(MIGRATIONS_DIR))
      .filter((name) => name.endsWith('.sql'))
      .sort();

    for (const filename of files) {
      const existing = await client.query<{ filename: string }>(
        'SELECT filename FROM schema_migrations WHERE filename = $1',
        [filename],
      );
      if ((existing.rowCount ?? 0) > 0) {
        logger.info({ filename }, 'Migration already applied, skipping');
        continue;
      }

      const sqlContent = await readFile(join(MIGRATIONS_DIR, filename), 'utf8');
      await client.query('BEGIN');
      try {
        await client.query(sqlContent);
        await client.query('INSERT INTO schema_migrations (filename) VALUES ($1)', [
          filename,
        ]);
        await client.query('COMMIT');
        logger.info({ filename }, 'Applied SQL migration');
      } catch (err) {
        await client.query('ROLLBACK');
        throw err;
      }
    }

    logger.info({ totalFiles: files.length }, 'Database migrations completed');
  } finally {
    client.release();
    await pool.end();
  }
}

runMigrations().catch((err: unknown) => {
  logger.error({ err }, 'Migration failed');
  process.exit(1);
});

