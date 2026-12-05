import { Client, Pool } from 'pg';
import { config, requireConfig } from '../lib/config.js';

// HTTP / job query pool sized by PG_POOL_MAX (default 10).
// Standalone LISTEN connections created via createDedicatedPgClient() are
// intentionally kept outside this pool (+1 connection above PG_POOL_MAX).
const pool = new Pool({
  connectionString: requireConfig('databaseUrl'),
  max: config.pgPoolMax
});

export { pool };

export function createDedicatedPgClient({
  applicationName = 'boonetools-listen',
  connectionString = requireConfig('databaseUrl')
} = {}) {
  return new Client({
    connectionString,
    application_name: applicationName,
    keepAlive: true,
    keepAliveInitialDelayMillis: 10_000
  });
}

export async function query(text, params = []) {
  return pool.query(text, params);
}

export async function getClient() {
  return pool.connect();
}

export async function closePool() {
  await pool.end();
}
