import { error, json } from '../lib/http.js';
import {
  loadDynamicFeeAllowlist,
  readVisitorSnapshot,
  visitorSnapshotKey
} from '../shared/visitor-snapshots.js';

async function response(kind, params, options = {}) {
  try { visitorSnapshotKey(kind, params); }
  catch (invalid) { return error(invalid.message, 400); }
  const getClient = options.getClient || (await import('../db/pool.js')).getClient;
  const client = await getClient();
  try {
    if (kind === 'affiliate-history') {
      const affiliate = String(params.affiliate || '').trim().toLowerCase();
      const allowlist = await (options.loadAllowlist || loadDynamicFeeAllowlist)(client);
      if (!allowlist) {
        return error('Shared data is warming up. Retrying shortly.', 503, { 'Retry-After': '5', 'Cache-Control': 'no-store' });
      }
      if (!allowlist.affiliates.has(affiliate)) {
        return error('Unknown dynamic fee affiliate', 404, { 'Cache-Control': 'public, max-age=60' });
      }
    }
    const snapshot = await (options.readSnapshot || readVisitorSnapshot)(client, kind, params);
    if (!snapshot) return error('Shared data is warming up. Retrying shortly.', 503, { 'Retry-After': '5', 'Cache-Control': 'no-store' });
    return json(snapshot, 200, { 'Cache-Control': snapshot.stale ? 'public, max-age=5' : 'public, max-age=15' });
  } finally { client.release(); }
}

export const handleDynamicFeeSnapshot = (_request, _url, options) => response('dynamic-fees', {}, options);
export const handleVaultExplorerSnapshot = (_request, _url, options) => response('vault', {}, options);
export const handleDynamicFeeHistory = (_request, url, options) => response('affiliate-history', { affiliate: url.searchParams.get('affiliate') || '' }, options);
