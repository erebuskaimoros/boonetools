const serializedClients = new WeakMap();

export function isPoolLike(client) {
  return Boolean(
    client
    && typeof client.connect === 'function'
    && typeof client.release !== 'function'
    && typeof client.totalCount === 'number'
  );
}

/**
 * Serialize overlapping `.query()` calls on a single `pg.Client` (e.g. an
 * advisory-lock session connection or a client shared across concurrent
 * provider-cooldown checks). `pg@8` emits a DeprecationWarning on concurrent
 * queries against the same `Client`, and `pg@9` removes its internal client
 * query queue. Pool instances are returned unchanged.
 */
export function serializePgClient(client) {
  if (!client || typeof client.query !== 'function' || isPoolLike(client)) {
    return client;
  }
  const existing = serializedClients.get(client);
  if (existing) return existing;

  let inFlight = null;
  const enqueueQuery = (...args) => {
    const previous = inFlight;
    let release;
    const gate = new Promise((resolve) => {
      release = resolve;
    });
    inFlight = gate;
    const done = () => {
      if (inFlight === gate) inFlight = null;
      release();
    };
    const execute = () => client.query(...args);
    if (!previous) {
      try {
        return Promise.resolve(execute()).finally(done);
      } catch (error) {
        done();
        return Promise.reject(error);
      }
    }
    return previous.then(execute).finally(done);
  };

  const proxy = new Proxy(client, {
    get(target, prop) {
      if (prop === 'query') return enqueueQuery;
      const value = Reflect.get(target, prop, target);
      return typeof value === 'function' ? value.bind(target) : value;
    }
  });

  serializedClients.set(client, proxy);
  serializedClients.set(proxy, proxy);
  return proxy;
}

export async function withAdvisoryLock(lockKey, callback) {
  // Resolve the configured pool only when a job actually takes a lock. Pure
  // builders can then be imported without production database credentials.
  const { pool } = await import('./pool.js');
  const rawClient = await pool.connect();
  const client = serializePgClient(rawClient);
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
    rawClient.release();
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
