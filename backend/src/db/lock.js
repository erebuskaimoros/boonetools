export async function withAdvisoryLock(lockKey, callback) {
  // Resolve the configured pool only when a job actually takes a lock. Pure
  // builders can then be imported without production database credentials.
  const { pool } = await import('./pool.js');
  const client = await pool.connect();
  let locked = false;

  try {
    const { rows } = await client.query('select pg_try_advisory_lock(hashtext($1)) as locked', [lockKey]);
    locked = Boolean(rows[0]?.locked);

    if (!locked) {
      return {
        ok: true,
        skipped: true,
        reason: 'lock_not_acquired'
      };
    }

    return await callback(client);
  } finally {
    if (locked) {
      await client.query('select pg_advisory_unlock(hashtext($1))', [lockKey]).catch(() => {});
    }
    client.release();
  }
}

export async function withAdvisoryLockRetry(lockKey, callback, options = {}) {
  const lockRunner = options.lockRunner || withAdvisoryLock;
  const maxWaitMs = Math.max(0, Number(options.maxWaitMs ?? 15_000));
  const retryIntervalMs = Math.max(10, Number(options.retryIntervalMs ?? 250));
  const now = typeof options.now === 'function' ? options.now : Date.now;
  const sleep = typeof options.sleep === 'function'
    ? options.sleep
    : (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const deadline = now() + maxWaitMs;
  let attempts = 0;

  while (true) {
    attempts += 1;
    const result = await lockRunner(lockKey, callback);
    if (!result || result.reason !== 'lock_not_acquired') {
      return result;
    }
    const remainingMs = deadline - now();
    if (remainingMs <= 0) {
      return { ...result, lock_attempts: attempts };
    }
    await sleep(Math.min(retryIntervalMs, remainingMs));
  }
}
