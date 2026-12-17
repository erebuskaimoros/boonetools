import test from 'node:test';
import assert from 'node:assert/strict';

const NOW = new Date('2026-08-19T12:00:00.000Z');

test('POL Tracker handler is cache-only and supports conditional responses', async () => {
  process.env.DATABASE_URL ||= 'postgresql://boonetools:test@127.0.0.1:5433/boonetools';
  const { handlePolTracker } = await import('../src/handlers/pol-tracker.js');
  const model = {
    key: 'pol-tracker:v3',
    schemaVersion: 3,
    payload: {
      as_of: NOW.toISOString(),
      daily: [{
        day: '2026-08-18',
        reserve_pol: { deployed_rune: 100, deployed_usd: 300 }
      }],
      warnings: []
    },
    etag: '"stored"',
    generatedAt: NOW.toISOString(),
    freshUntil: new Date(NOW.getTime() + 300_000).toISOString(),
    publishedAt: NOW.toISOString(),
    ageSeconds: 2,
    stale: false
  };
  const first = await handlePolTracker({ headers: {} }, null, {
    getReadModel: async () => model
  });
  assert.equal(first.status, 200);
  assert.deepEqual(first.body.daily[0].reserve_pol, {
    deployed_rune: 100,
    deployed_usd: 300
  });
  assert.equal(Object.hasOwn(first.body.daily[0], 'runepool'), false);
  assert.equal(first.headers['X-Boone-Cache'], 'hit');

  const second = await handlePolTracker({
    headers: { 'if-none-match': first.headers.ETag }
  }, null, { getReadModel: async () => model });
  assert.equal(second.status, 304);
  assert.equal(second.body, null);
});

test('POL Tracker handler publishes the current full two-sided System Income POL value', async () => {
  process.env.DATABASE_URL ||= 'postgresql://boonetools:test@127.0.0.1:5433/boonetools';
  const { handlePolTracker } = await import('../src/handlers/pol-tracker.js');
  const result = await handlePolTracker({ headers: {} }, null, {
    now: NOW,
    getReadModel: async () => ({
      key: 'pol-tracker:v3',
      schemaVersion: 3,
      payload: {
        as_of: '2026-08-18T23:59:58.000Z',
        latest: {
          day: '2026-08-18',
          system_income_pol: { position_rune: 717.82, position_usd: 345.01 }
        },
        daily: [],
        warnings: []
      },
      etag: 'stored',
      generatedAt: NOW.toISOString(),
      publishedAt: NOW.toISOString(),
      ageSeconds: 2,
      stale: false
    }),
    getSystemIncomePolReadModel: async () => ({
      payload: {
        as_of: '2026-08-19T11:59:00.000Z',
        summary: {
          total_rune_held_e8: '64541143934',
          total_rune_held_usd_e8: '31026335531',
          total_asset_value_rune_e8: '64575047021',
          total_asset_value_usd_e8: '31042633484',
          // These totals should agree, but the two independently reconciled
          // LP legs are the accounting boundary this regression protects.
          total_position_value_rune_e8: '129116190955',
          total_position_value_usd_e8: '62068969015'
        }
      },
      etag: 'system-income-pol',
      stale: false
    })
  });

  assert.equal(result.status, 200);
  assert.deepEqual(result.body.current.system_income_pol, {
    as_of: '2026-08-19T11:59:00.000Z',
    position_rune: 1291.16190955,
    position_usd: 620.68969015,
    rune_leg_usd: 310.26335531,
    asset_leg_usd: 310.42633484
  });
  assert.notEqual(
    result.body.current.system_income_pol.position_usd,
    result.body.latest.system_income_pol.position_usd
  );
});
test('POL Tracker handler returns a warming response instead of doing provider work', async () => {
  process.env.DATABASE_URL ||= 'postgresql://boonetools:test@127.0.0.1:5433/boonetools';
  const { handlePolTracker } = await import('../src/handlers/pol-tracker.js');
  const result = await handlePolTracker({ headers: {} }, null, {
    getReadModel: async () => null
  });
  assert.equal(result.status, 503);
  assert.equal(result.headers['Retry-After'], '300');
});

test('POL Tracker handler marks a recently republished source-day lag stale', async () => {
  process.env.DATABASE_URL ||= 'postgresql://boonetools:test@127.0.0.1:5433/boonetools';
  const { handlePolTracker } = await import('../src/handlers/pol-tracker.js');
  const result = await handlePolTracker({ headers: {} }, null, {
    now: new Date('2026-08-21T12:00:00.000Z'),
    getReadModel: async () => ({
      key: 'pol-tracker:v3',
      schemaVersion: 3,
      payload: {
        end_date: '2026-08-18',
        latest: {
          day: '2026-08-18',
          block_time: '2026-08-18T23:59:58.247Z',
          complete: true
        },
        coverage: {
          expected_days: 564,
          observed_days: 564,
          complete_days: 564,
          partial_days: 0,
          missing_days: 0,
          last_day: '2026-08-18'
        },
        daily: [],
        warnings: []
      },
      etag: 'stored',
      generatedAt: '2026-08-20T19:12:52.518Z',
      sourceUpdatedAt: '2026-08-18T23:59:58.247Z',
      freshUntil: '2026-08-22T07:12:52.518Z',
      publishedAt: '2026-08-20T19:12:52.570Z',
      ageSeconds: 60_000,
      stale: false
    })
  });

  assert.equal(result.status, 200);
  assert.equal(result.body.stale, true);
  assert.equal(result.body.target_end_date, '2026-08-20');
  assert.equal(result.body.coverage.expected_days, 566);
  assert.equal(result.body.coverage.observed_days, 564);
  assert.equal(result.body.coverage.missing_days, 2);
  assert.match(result.body.warnings.join(' '), /source is 2 days behind/i);
  assert.equal(result.body.read_model.stale, true);
  assert.equal(result.headers['X-Boone-Cache'], 'stale');
});

test('POL Tracker handler publishes live non-Treasury protocol-owned TCY from cached thornode-core:v1', async () => {
  process.env.DATABASE_URL ||= 'postgresql://boonetools:test@127.0.0.1:5433/boonetools';
  const { handlePolTracker } = await import('../src/handlers/pol-tracker.js');
  const result = await handlePolTracker({ headers: {} }, null, {
    now: NOW,
    getReadModel: async () => ({
      key: 'pol-tracker:v3',
      schemaVersion: 3,
      payload: {
        as_of: '2026-08-18T23:59:58.000Z',
        latest: { day: '2026-08-18' },
        daily: [],
        warnings: []
      },
      etag: 'stored',
      generatedAt: NOW.toISOString(),
      publishedAt: NOW.toISOString(),
      ageSeconds: 2,
      stale: false
    }),
    getThorNodeCoreSnapshot: async () => ({
      payload: {
        as_of: '2026-08-19T11:55:00.000Z',
        tcy_protocol_owned: { amount: '507395836152733' },
        tcy_claim_module: {
          name: 'tcy_claim',
          address: 'thor1ss8rrf3twa20kf9frdyru05dmu2kg9ll2efcyd',
          coins: [
            { denom: 'tcy', amount: '2559955233122028' },
            { denom: 'rune', amount: '1481075260' }
          ]
        },
        pools: [
          { asset: 'THOR.TCY', asset_tor_price: '10000000' }
        ],
        field_meta: {
          tcy_protocol_owned: { fetched_at: '2026-08-19T11:54:00.000Z' }
        }
      }
    })
  });

  assert.equal(result.status, 200);
  assert.equal(result.body.current.protocol_owned_tcy.tcy, 5073958.36152733);
  assert.equal(result.body.current.protocol_owned_tcy.price_usd, 0.1);
  assert.equal(result.body.current.protocol_owned_tcy.value_usd, 507395.83615273);
  assert.equal(result.body.current.protocol_owned_tcy.claim_module_tcy, 25599552.33122028);
  assert.equal(result.body.current.protocol_owned_tcy.unclaimed_claimer_tcy, 20525593.96969295);
  assert.equal(result.body.current.protocol_owned_tcy.pending_rune, 14.8107526);
  assert.equal(
    result.body.current.protocol_owned_tcy.module_address,
    'thor1ss8rrf3twa20kf9frdyru05dmu2kg9ll2efcyd'
  );
});
